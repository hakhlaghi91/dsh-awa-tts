package dev.awa.hwencoder;

import org.json.JSONObject;

import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Loopback bridge between the Debian editor and the hardware encoder.
 *
 * Framing (client to server): a 4 byte big-endian length followed by the
 * payload. A payload that starts with '{' is a JSON control message, anything
 * else is one raw YUV420 planar frame of the size announced by "start".
 *
 * The server answers with newline-delimited JSON status events. After "end" it
 * sends {"event":"file","bytes":N}, then the MP4 bytes, then {"event":"done"}.
 */
public final class EncoderServer {

    public interface Listener {
        void onStatus(String message);

        void onSession(boolean active);

        void onProgress(long frames, long bytes, double fps);
    }

    public static final int DEFAULT_PORT = 8930;

    private final Listener listener;
    private final String token;
    private final int port;
    private final File cacheDir;
    private ServerSocket serverSocket;
    private Thread acceptThread;
    private final AtomicBoolean running = new AtomicBoolean(false);
    private HardwareEncoder encoder;
    private byte[] frameBuffer;
    private volatile boolean cancelled = false;

    public EncoderServer(Listener listener, String token, int port, File cacheDir) {
        this.listener = listener;
        this.token = token;
        this.port = port;
        this.cacheDir = cacheDir;
    }

    public int port() {
        return port;
    }

    public void start() throws IOException {
        if (!running.compareAndSet(false, true)) return;
        serverSocket = new ServerSocket(port, 4, InetAddress.getByName("127.0.0.1"));
        acceptThread = new Thread(this::acceptLoop, "awa-encoder-accept");
        acceptThread.start();
        listener.onStatus("listening on 127.0.0.1:" + port);
    }

    public void stop() {
        running.set(false);
        cancelled = true;
        try {
            if (serverSocket != null) serverSocket.close();
        } catch (IOException ignored) {
            // closing an already closed socket is fine
        }
        serverSocket = null;
        if (encoder != null) {
            encoder.abort();
            encoder = null;
        }
        listener.onStatus("stopped");
    }

    public void cancelCurrentJob() {
        cancelled = true;
        if (encoder != null) {
            encoder.abort();
            encoder = null;
        }
        listener.onStatus("job cancelled");
    }

    private void acceptLoop() {
        while (running.get()) {
            try (Socket socket = serverSocket.accept()) {
                socket.setTcpNoDelay(true);
                handle(socket);
            } catch (Exception error) {
                if (running.get()) listener.onStatus("connection error: " + error.getMessage());
            } finally {
                listener.onSession(false);
            }
        }
    }

    private void handle(Socket socket) throws Exception {
        DataInputStream input = new DataInputStream(socket.getInputStream());
        OutputStream output = socket.getOutputStream();
        cancelled = false;
        boolean authenticated = false;
        boolean started = false;
        int frameSize = 0;
        long frameIndex = 0;
        double fps = 30;

        listener.onStatus("client connected");
        while (running.get()) {
            int length;
            try {
                length = input.readInt();
            } catch (IOException end) {
                break;
            }
            if (length <= 0 || length > 512 * 1024 * 1024) {
                event(output, "error", "invalid message length " + length);
                break;
            }
            // One reusable buffer for frame data: allocating a multi-megabyte
            // array per frame is most of the garbage this loop makes.
            boolean isJson;
            byte[] payload;
            if (frameSize > 0 && length == frameSize) {
                if (frameBuffer == null || frameBuffer.length != frameSize) frameBuffer = new byte[frameSize];
                input.readFully(frameBuffer);
                payload = frameBuffer;
                isJson = false;
            } else {
                payload = new byte[length];
                input.readFully(payload);
                isJson = payload.length > 0 && payload[0] == '{';
            }
            try {
            if (isJson) {
                JSONObject message = new JSONObject(new String(payload, StandardCharsets.UTF_8));
                String command = message.optString("cmd");
                switch (command) {
                    case "hello": {
                        if (!token.equals(message.optString("token"))) {
                            event(output, "error", "invalid token");
                            return;
                        }
                        authenticated = true;
                        JSONObject hello = new JSONObject();
                        hello.put("event", "hello");
                        hello.put("app", "awa-hw-encoder");
                        hello.put("port", port);
                        hello.put("encoders", CodecCatalog.videoEncodersJson());
                        writeLine(output, hello.toString());
                        break;
                    }
                    case "list": {
                        JSONObject list = new JSONObject();
                        list.put("event", "encoders");
                        list.put("encoders", CodecCatalog.videoEncodersJson());
                        writeLine(output, list.toString());
                        break;
                    }
                    case "start": {
                        if (!authenticated) {
                            event(output, "error", "say hello first");
                            return;
                        }
                        int width = message.getInt("width");
                        int height = message.getInt("height");
                        if (width % 2 != 0 || height % 2 != 0 || width < 16 || height < 16) {
                            event(output, "error", "width and height must be even and at least 16");
                            return;
                        }
                        fps = message.optDouble("fps", 30);
                        frameSize = width * height * 3 / 2;
                        frameIndex = 0;
                        File outputFile = new File(
                                cacheDir,
                                "hw-encoder-" + System.currentTimeMillis() + ".mp4");
                        encoder = new HardwareEncoder(new HardwareEncoder.Listener() {
                            @Override
                            public void onProgress(long frames, long bytes, double speed) {
                                listener.onProgress(frames, bytes, speed);
                                try {
                                    JSONObject progress = new JSONObject();
                                    progress.put("event", "progress");
                                    progress.put("frames", frames);
                                    progress.put("bytes", bytes);
                                    progress.put("fps", Math.round(speed * 10) / 10.0);
                                    writeLine(output, progress.toString());
                                } catch (Exception ignored) {
                                    // a closed socket ends reporting
                                }
                            }

                            @Override
                            public void onInfo(String info) {
                                listener.onStatus(info);
                                try {
                                    JSONObject status = new JSONObject();
                                    status.put("event", "status");
                                    status.put("message", info);
                                    writeLine(output, status.toString());
                                } catch (Exception ignored) {
                                    // the peer is gone; the UI still shows it
                                }
                            }
                        });
                        try {
                            encoder.start(
                                    message.optString("codec", "h264"),
                                    message.optString("encoder", ""),
                                    width,
                                    height,
                                    (int) Math.round(fps),
                                    message.optInt("bitrate", 4_000_000),
                                    message.optInt("keyframe", 2),
                                    outputFile,
                                    message.optBoolean("surface", true));
                        } catch (Exception error) {
                            encoder = null;
                            event(output, "error", "encoder start failed: " + error.getMessage());
                            return;
                        }
                        started = true;
                        JSONObject ready = new JSONObject();
                        ready.put("event", "started");
                        ready.put("encoder", encoder.codecName());
                        ready.put("frameSize", frameSize);
                        ready.put("fps", fps);
                        ready.put("surface", encoder.surfaceMode());
                        writeLine(output, ready.toString());
                        listener.onSession(true);
                        break;
                    }
                    case "end": {
                        if (!started || encoder == null) {
                            event(output, "error", "nothing to end");
                            return;
                        }
                        HardwareEncoder finished = encoder;
                        encoder = null;
                        started = false;
                        // Some encoders never report end of stream at high
                        // resolutions, so finalisation is bounded and the file
                        // is delivered either way.
                        final String[] finishError = {null};
                        Thread worker = new Thread(() -> {
                            try {
                                finished.finish();
                            } catch (Exception error) {
                                finishError[0] = String.valueOf(error.getMessage());
                            }
                        }, "awa-encoder-finish");
                        worker.start();
                        worker.join(30_000);
                        if (worker.isAlive()) {
                            event(output, "warning", "finalisation timed out; delivering the partial file");
                            finished.release();
                        }
                        if (finishError[0] != null) {
                            event(output, "warning", "finish reported: " + finishError[0]);
                        }
                        File file = finished.outputFile();
                        JSONObject header = new JSONObject();
                        header.put("event", "file");
                        header.put("bytes", file.length());
                        header.put("frames", finished.frameCount());
                        writeLine(output, header.toString());
                        try (FileInputStream stream = new FileInputStream(file)) {
                            byte[] buffer = new byte[64 * 1024];
                            int read;
                            while ((read = stream.read(buffer)) > 0) output.write(buffer, 0, read);
                            output.flush();
                        }
                        //noinspection ResultOfMethodCallIgnored
                        file.delete();
                        event(output, "done", null);
                        listener.onSession(false);
                        break;
                    }
                    case "abort": {
                        if (encoder != null) {
                            encoder.abort();
                            encoder = null;
                        }
                        started = false;
                        event(output, "aborted", null);
                        break;
                    }
                    default:
                        event(output, "error", "unknown command " + command);
                }
            } else {
                if (!started || encoder == null) {
                    event(output, "error", "no active encoder for frame data");
                    return;
                }
                if (payload.length != frameSize) {
                    event(output, "error", "frame size " + payload.length + " != " + frameSize);
                    return;
                }
                if (cancelled) {
                    event(output, "aborted", null);
                    return;
                }
                long pts = Math.round(frameIndex * 1_000_000L / fps);
                encoder.encode(payload, pts);
                frameIndex++;
            }
            } catch (Exception error) {
                event(output, "error", String.valueOf(error.getMessage()));
                if (encoder != null) {
                    encoder.abort();
                    encoder = null;
                }
                started = false;
            }
        }
        if (encoder != null) {
            encoder.abort();
            encoder = null;
        }
    }

    private static void writeLine(OutputStream output, String line) throws IOException {
        output.write((line + "\n").getBytes(StandardCharsets.UTF_8));
        output.flush();
    }

    private static void event(OutputStream output, String name, String message) {
        try {
            JSONObject json = new JSONObject();
            json.put("event", name);
            if (message != null) json.put("message", message);
            writeLine(output, json.toString());
        } catch (Exception ignored) {
            // the peer is gone
        }
    }
}
