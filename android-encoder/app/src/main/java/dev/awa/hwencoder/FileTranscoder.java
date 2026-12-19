package dev.awa.hwencoder;

import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.graphics.SurfaceTexture;
import android.media.Image;
import android.os.Handler;
import android.os.HandlerThread;
import android.view.Surface;

import java.io.File;
import java.io.IOException;
import java.nio.ByteBuffer;

/**
 * Local transcode: decode a whole video file with MediaCodec and encode it
 * again with the hardware encoder, all inside the app.
 *
 * The editor sends the file once instead of streaming every frame, so the
 * per-frame IPC disappears and the work runs at the encoder's own speed.
 */
public final class FileTranscoder {

    public interface Listener {
        void onProgress(long frames, double fps);

        void onInfo(String message);
    }

    private final Listener listener;

    public FileTranscoder(Listener listener) {
        this.listener = listener;
    }

    /** Decode `input` and encode it into `output`; returns the frame count. */
    public long run(File input, File output, String codecKind, int bitrate, int keyframe,
                    boolean surfaceEncode, boolean surfaceDecode) throws IOException {
        MediaExtractor extractor = new MediaExtractor();
        extractor.setDataSource(input.getAbsolutePath());
        int trackIndex = -1;
        MediaFormat trackFormat = null;
        for (int index = 0; index < extractor.getTrackCount(); index++) {
            MediaFormat format = extractor.getTrackFormat(index);
            String mime = format.getString(MediaFormat.KEY_MIME);
            if (mime != null && mime.startsWith("video/")) {
                trackIndex = index;
                trackFormat = format;
                break;
            }
        }
        if (trackIndex < 0 || trackFormat == null) throw new IOException("the file has no video track");
        extractor.selectTrack(trackIndex);

        int width = trackFormat.getInteger(MediaFormat.KEY_WIDTH);
        int height = trackFormat.getInteger(MediaFormat.KEY_HEIGHT);
        int fps = trackFormat.containsKey(MediaFormat.KEY_FRAME_RATE)
                ? Math.max(1, trackFormat.getInteger(MediaFormat.KEY_FRAME_RATE))
                : 30;
        listener.onInfo("decoding " + width + "x" + height + " at " + fps + "fps");

        MediaCodec decoder = MediaCodec.createDecoderByType(trackFormat.getString(MediaFormat.KEY_MIME));
        SurfaceTexture surfaceTexture = null;
        HandlerThread frameThread = null;
        if (surfaceDecode) {
            frameThread = new HandlerThread("awa-decoded-frames");
            frameThread.start();
        }
        // The surface is created after the encoder (it owns the external
        // texture), so the decoder is configured below.
        decoder.configure(trackFormat, null, null, 0);
        decoder.start();

        HardwareEncoder encoder = new HardwareEncoder(new HardwareEncoder.Listener() {
            @Override
            public void onProgress(long frames, long bytes, double speed) {
            }

            @Override
            public void onInfo(String info) {
                listener.onInfo(info);
            }
        });
        encoder.start(codecKind, "", width, height, fps, bitrate, keyframe, output, surfaceEncode);

        final SurfaceTexture[] textureHolder = {null};
        // A fresh latch per frame: the listener only counts down the frame
        // that is actually being waited for.
        final java.util.concurrent.atomic.AtomicReference<java.util.concurrent.CountDownLatch> pendingFrame =
                new java.util.concurrent.atomic.AtomicReference<>();
        boolean useSurface = surfaceDecode && surfaceEncode;
        if (useSurface) {
            int texture = encoder.externalTextureId();
            if (texture != 0) {
                surfaceTexture = new SurfaceTexture(texture);
                surfaceTexture.setOnFrameAvailableListener(
                        (st) -> {
                            java.util.concurrent.CountDownLatch latch = pendingFrame.get();
                            if (latch != null) latch.countDown();
                        },
                        new Handler(frameThread.getLooper()));
                Surface surface = new Surface(surfaceTexture);
                decoder.stop();
                decoder.reset();
                decoder.configure(trackFormat, surface, null, 0);
                decoder.start();
                textureHolder[0] = surfaceTexture;
                listener.onInfo("decoding straight into the GPU texture");
            } else {
                useSurface = false;
            }
        }
        float[] textureMatrix = new float[16];
        android.opengl.Matrix.setIdentityM(textureMatrix, 0);

        byte[] frame = new byte[width * height * 3 / 2];
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        boolean inputDone = false;
        boolean outputDone = false;
        long frames = 0;
        long startedAt = System.currentTimeMillis();

        while (!outputDone) {
            if (!inputDone) {
                int inputIndex = decoder.dequeueInputBuffer(1_000);
                if (inputIndex >= 0) {
                    ByteBuffer buffer = decoder.getInputBuffer(inputIndex);
                    int size = extractor.readSampleData(buffer, 0);
                    if (size < 0) {
                        decoder.queueInputBuffer(inputIndex, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                        inputDone = true;
                    } else {
                        decoder.queueInputBuffer(inputIndex, 0, size, extractor.getSampleTime(), 0);
                        extractor.advance();
                    }
                }
            }
            int outputIndex = decoder.dequeueOutputBuffer(info, 1_000);
            if (outputIndex >= 0) {
                boolean endOfStream = (info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0;
                if (useSurface) {
                    // The decoder writes the picture into our texture; the GL
                    // thread only draws it once the frame is really there.
                    java.util.concurrent.CountDownLatch latch = new java.util.concurrent.CountDownLatch(1);
                    pendingFrame.set(latch);
                    decoder.releaseOutputBuffer(outputIndex, true);
                    try {
                        if (!latch.await(2, java.util.concurrent.TimeUnit.SECONDS)) {
                            listener.onInfo("a decoded frame never arrived");
                        }
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    }
                    pendingFrame.set(null);
                    if (info.size > 0) {
                        textureHolder[0].updateTexImage();
                        textureHolder[0].getTransformMatrix(textureMatrix);
                        encoder.encodeExternal(textureMatrix, Math.max(0, info.presentationTimeUs));
                        frames += 1;
                        if (frames % 10 == 0) {
                            double seconds = (System.currentTimeMillis() - startedAt) / 1000.0;
                            listener.onProgress(frames, frames / Math.max(0.001, seconds));
                        }
                    }
                } else if (info.size > 0) {
                    Image image = decoder.getOutputImage(outputIndex);
                    if (image != null) {
                        copyImage(image, frame, width, height);
                        encoder.encode(frame, Math.max(0, info.presentationTimeUs));
                        frames += 1;
                        if (frames % 10 == 0) {
                            double seconds = (System.currentTimeMillis() - startedAt) / 1000.0;
                            listener.onProgress(frames, frames / Math.max(0.001, seconds));
                        }
                    }
                    decoder.releaseOutputBuffer(outputIndex, false);
                } else {
                    decoder.releaseOutputBuffer(outputIndex, false);
                }
                if (endOfStream) outputDone = true;
            }
        }
        decoder.stop();
        decoder.release();
        extractor.release();
        if (surfaceTexture != null) surfaceTexture.release();
        if (frameThread != null) frameThread.quitSafely();
        encoder.finish();
        return frames;
    }

    /** Copy a decoded image (any plane layout) into a packed YUV420 planar frame. */
    private static void copyImage(Image image, byte[] target, int width, int height) {
        Image.Plane[] planes = image.getPlanes();
        copyPlane(planes[0], target, 0, width, height);
        copyPlane(planes[1], target, width * height, width / 2, height / 2);
        copyPlane(planes[2], target, width * height + (width / 2) * (height / 2), width / 2, height / 2);
    }

    private static void copyPlane(Image.Plane plane, byte[] target, int offset, int width, int height) {
        ByteBuffer buffer = plane.getBuffer();
        int rowStride = plane.getRowStride();
        int pixelStride = plane.getPixelStride();
        int base = buffer.position();
        ByteBuffer reader = buffer.duplicate();
        if (pixelStride == 1) {
            // Bulk row copy: one get per row instead of one per pixel.
            for (int row = 0; row < height; row++) {
                reader.position(base + row * rowStride);
                reader.get(target, offset + row * width, width);
            }
            return;
        }
        for (int row = 0; row < height; row++) {
            int rowBase = base + row * rowStride;
            int targetRow = offset + row * width;
            for (int col = 0; col < width; col++) {
                target[targetRow + col] = buffer.get(rowBase + col * pixelStride);
            }
        }
    }
}
