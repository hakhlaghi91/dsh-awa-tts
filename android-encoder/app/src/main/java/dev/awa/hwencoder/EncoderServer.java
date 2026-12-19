package dev.awa.hwencoder;

import org.json.JSONObject;

import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.nio.ByteBuffer;
import java.nio.channels.ServerSocketChannel;
import java.nio.channels.SocketChannel;
import java.nio.charset.StandardCharsets;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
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
 *
 * Several connections are served at once (up to {@link #MAX_SESSIONS}), each
 * with its own encoder, and frames are read straight into a direct buffer so
 * they go to the GL texture without a second copy.
 */
public final class EncoderServer {

    public interface Listener {
        void onStatus(String message);

        void onSessionCount(int count);

        void onProgress(long frames, long bytes, double fps);
    }

    public static final int DEFAULT_PORT = 8930;
    public static final int MAX_SESSIONS = 3;
    private static final int MAX_MESSAGE = 64 * 1024 * 1024;

    private final Listener listener;
    private final String token;
    private final int port;
    private final java.io.File cacheDir;
    private final Set<Session> sessions = ConcurrentHashMap.newKeySet();
    private final AtomicBoolean running = new AtomicBoolean(false);
    private ServerSocketChannel serverChannel;
    private Thread acceptThread;

    public EncoderServer(Listener listener, String token, int port, java.io.File cacheDir) {
        this.listener = listener;
        this.token = token;
        this.port = port;
        this.cacheDir = cacheDir;
    }

    public int port() {
        return port;
    }

    public int sessionCount() {
        return sessions.size();
    }

    public void start() throws IOException {
        if (!running.compareAndSet(false, true)) return;
        serverChannel = ServerSocketChannel.open();
        serverChannel.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 8);
        acceptThread = new Thread(this::acceptLoop, "awa-encoder-accept");
        acceptThread.start();
        Thread watchdog = new Thread(this::watchdogLoop, "awa-encoder-watchdog");
        watchdog.setDaemon(true);
        watchdog.start();
        listener.onStatus("listening on 127.0.0.1:" + port);
    }

    public void stop() {
        running.set(false);
        try {
            if (serverChannel != null) serverChannel.close();
        } catch (IOException ignored) {
            // already closed
        }
        serverChannel = null;
        for (Session session : sessions.toArray(new Session[0])) session.cancel();
        sessions.clear();
        listener.onSessionCount(0);
        listener.onStatus("stopped");
    }

    /** Cancel every running job; the server keeps listening. */
    public void cancelCurrentJobs() {
        for (Session session : sessions.toArray(new Session[0])) session.cancel();
    }

    /**
     * A client that vanishes (killed process, frozen app) must not keep a
     * hardware encoder forever: a session with no traffic for a minute is
     * closed and its codec released.
     */
    private void watchdogLoop() {
        while (running.get()) {
            try {
                Thread.sleep(5000);
            } catch (InterruptedException interrupted) {
                return;
            }
            long now = System.currentTimeMillis();
            for (Session session : sessions.toArray(new Session[0])) {
                // A running job keeps the session alive by itself.
                if (!session.busy && now - session.lastActivityAt > 60_000) {
                    listener.onStatus("closing an idle session");
                    session.cancel();
                    session.closeChannel();
                }
            }
        }
    }

    private void acceptLoop() {
        while (running.get()) {
            SocketChannel channel;
            try {
                channel = serverChannel.accept();
            } catch (IOException error) {
                if (running.get()) listener.onStatus("accept failed: " + error.getMessage());
                continue;
            }
            try {
                channel.socket().setTcpNoDelay(true);
                channel.configureBlocking(true);
            } catch (IOException error) {
                closeQuietly(channel);
                continue;
            }
            if (sessions.size() >= MAX_SESSIONS) {
                listener.onStatus("refused a connection: " + MAX_SESSIONS + " sessions already running");
                closeQuietly(channel);
                continue;
            }
            Session session = new Session(channel);
            sessions.add(session);
            listener.onSessionCount(sessions.size());
            Thread thread = new Thread(session, "awa-encoder-session");
            thread.start();
        }
    }

    private static void closeQuietly(SocketChannel channel) {
        try {
            channel.close();
        } catch (IOException ignored) {
            // nothing to do
        }
    }

    /** One client connection: control messages, frames and its own encoder. */
    private final class Session implements Runnable {
        private final SocketChannel channel;
        private final ByteBuffer header = ByteBuffer.allocateDirect(4);
        private ByteBuffer frameBuffer;
        private HardwareEncoder encoder;
        private volatile boolean cancelled = false;
        private volatile boolean finished = false;
        private volatile long lastActivityAt = System.currentTimeMillis();
        private volatile boolean busy = false;
        private boolean authenticated = false;
        private boolean started = false;
        private int frameSize = 0;
        private long frameIndex = 0;
        private double fps = 30;
        private java.io.File incomingFile;
        private java.io.OutputStream incomingStream;
        private long incomingRemaining = 0;
        private JSONObject pendingFileJob;

        Session(SocketChannel channel) {
            this.channel = channel;
        }

        void closeChannel() {
            closeQuietly(channel);
        }

        void cancel() {
            cancelled = true;
            HardwareEncoder current = encoder;
            encoder = null;
            if (current != null) current.abort();
        }

        private void writeLine(String line) {
            try {
                channel.write(ByteBuffer.wrap((line + "\n").getBytes(StandardCharsets.UTF_8)));
            } catch (IOException ignored) {
                // the peer is gone
            }
        }

        private void event(String name, String message) {
            try {
                JSONObject json = new JSONObject();
                json.put("event", name);
                if (message != null) json.put("message", message);
                writeLine(json.toString());
            } catch (Exception ignored) {
                // the peer is gone
            }
        }

        private boolean readFully(ByteBuffer target) throws IOException {
            while (target.hasRemaining()) {
                int read = channel.read(target);
                if (read < 0) return false;
            }
            target.flip();
            return true;
        }

        @Override
        public void run() {
            try {
                while (running.get() && !finished) {
                    header.clear();
                    if (!readFully(header)) break;
                    lastActivityAt = System.currentTimeMillis();
                    int length = header.getInt();
                    if (length <= 0 || length > MAX_MESSAGE) {
                        event("error", "invalid message length " + length);
                        break;
                    }
                    ByteBuffer payload;
                    boolean isFrame = started && frameSize > 0 && length == frameSize;
                    if (isFrame) {
                        if (frameBuffer == null || frameBuffer.capacity() != frameSize) {
                            frameBuffer = ByteBuffer.allocateDirect(frameSize);
                        }
                        frameBuffer.clear();
                        payload = frameBuffer;
                    } else {
                        payload = ByteBuffer.allocateDirect(length);
                    }
                    if (!readFully(payload)) break;
                    lastActivityAt = System.currentTimeMillis();
                    if (!isFrame && incomingStream != null) {
                        byte[] bytes = new byte[payload.remaining()];
                        payload.get(bytes);
                        incomingStream.write(bytes);
                        incomingRemaining -= bytes.length;
                        if (incomingRemaining <= 0) {
                            incomingStream.close();
                            incomingStream = null;
                            transcodeFile();
                        }
                    } else if (isFrame) {
                        encodeFrame(payload);
                    } else {
                        dispatch(StandardCharsets.UTF_8.decode(payload).toString());
                    }
                }
            } catch (Exception error) {
                event("error", String.valueOf(error.getMessage()));
            } finally {
                cancel();
                closeQuietly(channel);
                sessions.remove(this);
                listener.onSessionCount(sessions.size());
            }
        }

        private void encodeFrame(ByteBuffer yuv) throws IOException {
            if (cancelled) {
                event("aborted", null);
                finished = true;
                return;
            }
            long pts = Math.round(frameIndex * 1_000_000L / fps);
            encoder.encodeDirect(yuv, pts);
            frameIndex++;
        }

        private void dispatch(String text) {
            JSONObject message;
            try {
                message = new JSONObject(text);
            } catch (Exception error) {
                event("error", "invalid JSON");
                return;
            }
            String command = message.optString("cmd");
            try {
                switch (command) {
                    case "hello":
                        if (!token.equals(message.optString("token"))) {
                            event("error", "invalid token");
                            finished = true;
                            return;
                        }
                        authenticated = true;
                        try {
                            JSONObject hello = new JSONObject();
                            hello.put("event", "hello");
                            hello.put("app", "awa-hw-encoder");
                            hello.put("port", port);
                            hello.put("encoders", CodecCatalog.videoEncodersJson());
                            writeLine(hello.toString());
                        } catch (Exception error) {
                            event("error", "cannot list encoders: " + error.getMessage());
                        }
                        break;
                    case "list":
                        try {
                            JSONObject list = new JSONObject();
                            list.put("event", "encoders");
                            list.put("encoders", CodecCatalog.videoEncodersJson());
                            writeLine(list.toString());
                        } catch (Exception error) {
                            event("error", "cannot list encoders: " + error.getMessage());
                        }
                        break;
                    case "start":
                        start(message);
                        break;
                    case "end":
                        end();
                        break;
                    case "file-begin":
                        beginFile(message);
                        break;
                    case "file-cancel":
                        if (incomingStream != null) {
                            incomingStream.close();
                            incomingStream = null;
                            //noinspection ResultOfMethodCallIgnored
                            incomingFile.delete();
                        }
                        event("aborted", null);
                        break;
                    case "selftest":
                        selfTest(message);
                        break;
                    case "abort":
                        cancel();
                        event("aborted", null);
                        break;
                    default:
                        event("error", "unknown command " + command);
                }
            } catch (Exception error) {
                event("error", String.valueOf(error.getMessage()));
            }
        }

        private void start(JSONObject message) throws Exception {
            if (!authenticated) {
                event("error", "say hello first");
                return;
            }
            if (encoder != null) {
                event("error", "a job is already running on this connection");
                return;
            }
            int width = message.getInt("width");
            int height = message.getInt("height");
            if (width % 2 != 0 || height % 2 != 0 || width < 16 || height < 16) {
                event("error", "width and height must be even and at least 16");
                return;
            }
            fps = message.optDouble("fps", 30);
            frameSize = width * height * 3 / 2;
            frameIndex = 0;
            cancelled = false;
            java.io.File outputFile = new java.io.File(cacheDir, "hw-encoder-" + System.currentTimeMillis() + ".mp4");
            HardwareEncoder created = new HardwareEncoder(new HardwareEncoder.Listener() {
                @Override
                public void onProgress(long frames, long bytes, double speed) {
                    listener.onProgress(frames, bytes, speed);
                    try {
                        JSONObject progress = new JSONObject();
                        progress.put("event", "progress");
                        progress.put("frames", frames);
                        progress.put("bytes", bytes);
                        progress.put("fps", Math.round(speed * 10) / 10.0);
                        writeLine(progress.toString());
                    } catch (Exception ignored) {
                        // the peer is gone
                    }
                }

                @Override
                public void onInfo(String info) {
                    listener.onStatus(info);
                    event("status", info);
                }
            });
            try {
                created.start(
                        message.optString("codec", "h264"),
                        message.optString("encoder", ""),
                        width, height, (int) Math.round(fps),
                        message.optInt("bitrate", 4_000_000),
                        message.optInt("keyframe", 2),
                        outputFile,
                        message.optBoolean("surface", true));
            } catch (Exception error) {
                created.abort();
                event("error", "encoder start failed: " + error.getMessage());
                return;
            }
            encoder = created;
            started = true;
            try {
                JSONObject ready = new JSONObject();
                ready.put("event", "started");
                ready.put("encoder", created.codecName());
                ready.put("frameSize", frameSize);
                ready.put("fps", fps);
                ready.put("surface", created.surfaceMode());
                writeLine(ready.toString());
            } catch (Exception ignored) {
                // the peer is gone
            }
        }

        /**
         * Encode synthetic frames without the socket, to find the ceiling of
         * the GL upload plus the encoder alone.
         */
        private void selfTest(JSONObject message) throws Exception {
            int width = message.getInt("width");
            int height = message.getInt("height");
            int frames = Math.min(600, Math.max(10, message.optInt("frames", 120)));
            int bitrate = message.optInt("bitrate", 8_000_000);
            double testFps = message.optDouble("fps", 30);
            HardwareEncoder test = new HardwareEncoder(new HardwareEncoder.Listener() {
                @Override
                public void onProgress(long done, long bytes, double speed) {
                }

                @Override
                public void onInfo(String info) {
                    listener.onStatus(info);
                }
            });
            java.io.File file = new java.io.File(cacheDir, "selftest-" + System.currentTimeMillis() + ".mp4");
            java.nio.ByteBuffer frame = java.nio.ByteBuffer.allocateDirect(width * height * 3 / 2);
            for (int index = 0; index < frame.capacity(); index++) {
                frame.put(index, (byte) ((index * 7) & 0xff));
            }
            test.start(message.optString("codec", "h264"), "", width, height,
                    (int) Math.round(testFps), bitrate, 2, file, true);
            long started = System.currentTimeMillis();
            for (int index = 0; index < frames; index++) {
                test.encodeDirect(frame, Math.round(index * 1_000_000L / testFps));
            }
            long encodeMs = System.currentTimeMillis() - started;
            test.finish();
            long totalMs = System.currentTimeMillis() - started;
            //noinspection ResultOfMethodCallIgnored
            file.delete();
            JSONObject result = new JSONObject();
            result.put("event", "selftest");
            result.put("frames", frames);
            result.put("encodeMs", encodeMs);
            result.put("totalMs", totalMs);
            result.put("fps", Math.round(frames * 1000.0 / Math.max(1, encodeMs) * 10) / 10.0);
            result.put("width", width);
            result.put("height", height);
            writeLine(result.toString());
        }

        /**
         * A whole file arrives in chunks; when it is complete the app decodes
         * and encodes it locally, so only the file crosses the socket.
         */
        private void beginFile(JSONObject message) throws Exception {
            if (!authenticated) {
                event("error", "say hello first");
                return;
            }
            long bytes = message.getLong("bytes");
            if (bytes <= 0 || bytes > 4L * 1024 * 1024 * 1024) {
                event("error", "invalid file size");
                return;
            }
            incomingFile = new java.io.File(cacheDir, "transcode-input-" + System.currentTimeMillis() + ".mp4");
            incomingStream = new java.io.FileOutputStream(incomingFile);
            incomingRemaining = bytes;
            pendingFileJob = message;
            event("file-accepting", null);
        }

        private void transcodeFile() throws Exception {
            JSONObject job = pendingFileJob;
            pendingFileJob = null;
            if (job == null) return;
            busy = true;
            lastActivityAt = System.currentTimeMillis();
            event("status", "transcoding " + incomingFile.length() + " bytes");
            final String[] encodeError = {null};
            final long[] encodedFrames = {0};
            Thread worker = new Thread(() -> {
                try {
                    FileTranscoder transcoder = new FileTranscoder(new FileTranscoder.Listener() {
                        @Override
                        public void onProgress(long frames, double speed) {
                            lastActivityAt = System.currentTimeMillis();
                            try {
                                JSONObject progress = new JSONObject();
                                progress.put("event", "progress");
                                progress.put("frames", frames);
                                progress.put("fps", Math.round(speed * 10) / 10.0);
                                writeLine(progress.toString());
                            } catch (Exception ignored) {
                                // the peer is gone
                            }
                        }

                        @Override
                        public void onInfo(String info) {
                            listener.onStatus(info);
                            event("status", info);
                        }
                    });
                    encodedFrames[0] = transcoder.run(
                            incomingFile,
                            new java.io.File(cacheDir, "transcode-output-" + System.currentTimeMillis() + ".mp4"),
                            job.optString("codec", "h264"),
                            job.optInt("bitrate", 8_000_000),
                            job.optInt("keyframe", 2),
                            job.optBoolean("surface", true),
                            !"buffer".equals(job.optString("decode", "surface")));
                } catch (Exception error) {
                    encodeError[0] = String.valueOf(error.getMessage());
                }
            }, "awa-encoder-transcode");
            worker.start();
            worker.join(30L * 60L * 1000L);
            if (worker.isAlive()) {
                event("error", "transcode timed out");
                return;
            }
            if (encodeError[0] != null) {
                event("error", "transcode failed: " + encodeError[0]);
                return;
            }
            java.io.File produced = newestTranscodeOutput();
            if (produced == null) {
                event("error", "no output file");
                return;
            }
            sendFile(produced, encodedFrames[0]);
            //noinspection ResultOfMethodCallIgnored
            produced.delete();
            //noinspection ResultOfMethodCallIgnored
            incomingFile.delete();
            busy = false;
            lastActivityAt = System.currentTimeMillis();
        }

        private java.io.File newestTranscodeOutput() {
            java.io.File[] files = cacheDir.listFiles((dir, name) -> name.startsWith("transcode-output-"));
            if (files == null || files.length == 0) return null;
            java.io.File newest = files[0];
            for (java.io.File file : files) if (file.lastModified() > newest.lastModified()) newest = file;
            return newest;
        }

        private void sendFile(java.io.File file, long frames) throws Exception {
            JSONObject header = new JSONObject();
            header.put("event", "file");
            header.put("bytes", file.length());
            header.put("frames", frames);
            writeLine(header.toString());
            java.io.FileInputStream stream = new java.io.FileInputStream(file);
            try {
                byte[] chunk = new byte[256 * 1024];
                int read;
                while ((read = stream.read(chunk)) > 0) {
                    ByteBuffer out = ByteBuffer.wrap(chunk, 0, read);
                    while (out.hasRemaining()) channel.write(out);
                }
            } finally {
                stream.close();
            }
            event("done", null);
        }

        private void end() throws Exception {
            HardwareEncoder finishedEncoder = encoder;
            if (!started || finishedEncoder == null) {
                event("error", "nothing to end");
                return;
            }
            encoder = null;
            started = false;
            final String[] finishError = {null};
            Thread worker = new Thread(() -> {
                try {
                    finishedEncoder.finish();
                } catch (Exception error) {
                    finishError[0] = String.valueOf(error.getMessage());
                }
            }, "awa-encoder-finish");
            worker.start();
            worker.join(30_000);
            if (worker.isAlive()) {
                event("warning", "finalisation timed out; delivering the partial file");
                finishedEncoder.release();
            }
            if (finishError[0] != null) event("warning", "finish reported: " + finishError[0]);
            java.io.File file = finishedEncoder.outputFile();
            try {
                JSONObject header = new JSONObject();
                header.put("event", "file");
                header.put("bytes", file.length());
                header.put("frames", finishedEncoder.frameCount());
                writeLine(header.toString());
                java.io.FileInputStream stream = new java.io.FileInputStream(file);
                try {
                    byte[] chunk = new byte[256 * 1024];
                    int read;
                    while ((read = stream.read(chunk)) > 0) {
                        ByteBuffer out = ByteBuffer.wrap(chunk, 0, read);
                        while (out.hasRemaining()) channel.write(out);
                    }
                } finally {
                    stream.close();
                }
                //noinspection ResultOfMethodCallIgnored
                file.delete();
                event("done", null);
            } finally {
                finished = true;
            }
        }
    }
}
