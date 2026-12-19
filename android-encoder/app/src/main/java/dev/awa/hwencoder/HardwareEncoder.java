package dev.awa.hwencoder;

import android.media.Image;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.media.MediaMuxer;

import java.io.File;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * Hardware H.264/H.265 encoder: raw YUV420 planar frames in, a video-only MP4
 * out. MediaCodec does the encoding, MediaMuxer writes the container.
 */
public final class HardwareEncoder {

    public interface Listener {
        void onProgress(long frames, long bytes, double fps);

        void onInfo(String message);
    }

    private final Listener listener;
    private MediaCodec codec;
    private MediaMuxer muxer;
    private int trackIndex = -1;
    private boolean muxerStarted = false;
    private long frames = 0;
    private long bytes = 0;
    private long startedAt = 0;
    private int frameWidth;
    private int frameHeight;
    private String codecName = "";
    private File outputFile;
    private EglFrameSink frameSink;
    private android.view.Surface inputSurface;
    private boolean surfaceMode;
    private boolean asyncMode;
    private final CountDownLatch endOfStream = new CountDownLatch(1);
    private volatile String asyncError;

    public boolean surfaceMode() {
        return surfaceMode;
    }

    /** The external texture a SurfaceTexture can write decoded frames into. */
    public int externalTextureId() {
        return frameSink != null ? frameSink.externalTextureId() : 0;
    }

    /** Encode a decoded frame that already lives in the external texture. */
    public void encodeExternal(float[] textureMatrix, long presentationTimeUs) {
        if (!surfaceMode) throw new IllegalStateException("external frames need surface output");
        frameSink.drawExternal(textureMatrix, presentationTimeUs);
        frames++;
        if (System.currentTimeMillis() - startedAt >= 1000 && frames % 10 == 0) {
            double seconds = (System.currentTimeMillis() - startedAt) / 1000.0;
            listener.onProgress(frames, bytes, frames / Math.max(0.001, seconds));
        }
    }

    public HardwareEncoder(Listener listener) {
        this.listener = listener;
    }

    public String codecName() {
        return codecName;
    }

    public File outputFile() {
        return outputFile;
    }

    public long frameCount() {
        return frames;
    }

    public long byteCount() {
        return bytes;
    }

    /**
     * Configure the encoder. `codec` is "h264" or "hevc"; `encoderName` may be
     * empty to let the platform pick the best encoder for the mime type.
     */
    public void start(String codecKind, String encoderName, int width, int height, int fps,
                      int bitrate, int keyframeSeconds, File output, boolean useSurface) throws IOException {
        String mime = "hevc".equalsIgnoreCase(codecKind)
                ? MediaFormat.MIMETYPE_VIDEO_HEVC
                : MediaFormat.MIMETYPE_VIDEO_AVC;
        this.frameWidth = width;
        this.frameHeight = height;
        this.outputFile = output;
        this.startedAt = System.currentTimeMillis();
        this.frames = 0;
        this.bytes = 0;

        MediaFormat format = MediaFormat.createVideoFormat(mime, width, height);
        format.setInteger(MediaFormat.KEY_BIT_RATE, bitrate);
        format.setInteger(MediaFormat.KEY_FRAME_RATE, fps);
        format.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, Math.max(1, keyframeSeconds));
        format.setInteger(MediaFormat.KEY_BITRATE_MODE,
                MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_VBR);
        format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, width * height * 3 / 2);

        if (encoderName != null && !encoderName.isEmpty()) {
            codec = MediaCodec.createByCodecName(encoderName);
        } else {
            codec = MediaCodec.createEncoderByType(mime);
        }
        codecName = codec.getName();
        surfaceMode = useSurface;
        if (!useSurface) {
            format.setInteger(MediaFormat.KEY_COLOR_FORMAT,
                    MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible);
        }
        codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        if (useSurface) {
            inputSurface = codec.createInputSurface();
            frameSink = new EglFrameSink(inputSurface, width, height);
            // Asynchronous output: the muxer runs on the codec's own thread
            // while we keep drawing the next frames.
            asyncMode = true;
            android.os.HandlerThread thread = new android.os.HandlerThread("awa-encoder-codec");
            thread.start();
            codec.setCallback(new MediaCodec.Callback() {
                @Override
                public void onInputBufferAvailable(MediaCodec codec, int index) {
                    // Surface input carries no input buffers.
                }

                @Override
                public void onOutputBufferAvailable(MediaCodec codec, int index, MediaCodec.BufferInfo info) {
                    try {
                        handleOutput(index, info);
                    } catch (IOException error) {
                        asyncError = error.getMessage();
                    }
                }

                @Override
                public void onError(MediaCodec codec, MediaCodec.CodecException error) {
                    asyncError = error.getDiagnosticInfo();
                    endOfStream.countDown();
                }

                @Override
                public void onOutputFormatChanged(MediaCodec codec, MediaFormat format) {
                    try {
                        onFormat(format);
                    } catch (IOException error) {
                        asyncError = error.getMessage();
                    }
                }
            }, new android.os.Handler(thread.getLooper()));
        }
        codec.start();
        muxer = new MediaMuxer(output.getAbsolutePath(), MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
        listener.onInfo("encoder " + codecName + " · " + width + "x" + height + " · " + fps + "fps · " + bitrate + "bps");
    }

    /** Copy one YUV420 planar frame (Y then U then V, no padding) into the codec. */
    public void encode(byte[] yuv420p, long presentationTimeUs) throws IOException {
        if (surfaceMode) {
            frameSink.draw(yuv420p, presentationTimeUs);
            frames++;
            // Output is drained by the asynchronous callback; calling the
            // synchronous drain here would throw in async mode.
            if (System.currentTimeMillis() - startedAt >= 1000 && frames % 10 == 0) {
                double seconds = (System.currentTimeMillis() - startedAt) / 1000.0;
                listener.onProgress(frames, bytes, frames / Math.max(0.001, seconds));
            }
            return;
        }
        int inputIndex = -1;
        // Wait for the codec while draining output, so a slow encoder never
        // silently drops frames.
        for (int attempt = 0; attempt < 200 && inputIndex < 0; attempt++) {
            inputIndex = codec.dequeueInputBuffer(10_000);
            if (inputIndex < 0) drain(false);
        }
        if (inputIndex < 0) {
            throw new IOException("the encoder accepted no input for 2 seconds");
        }
        {
            Image image = codec.getInputImage(inputIndex);
            if (image == null) {
                throw new IOException("the encoder does not expose an input image");
            }
            copyPlane(image.getPlanes()[0], yuv420p, 0, frameWidth, frameHeight);
            copyPlane(image.getPlanes()[1], yuv420p, frameWidth * frameHeight, frameWidth / 2, frameHeight / 2);
            copyPlane(image.getPlanes()[2], yuv420p,
                    frameWidth * frameHeight + (frameWidth / 2) * (frameHeight / 2),
                    frameWidth / 2, frameHeight / 2);
            codec.queueInputBuffer(inputIndex, 0, yuv420p.length, presentationTimeUs, 0);
            frames++;
            drain(false);
        }
        if (System.currentTimeMillis() - startedAt >= 1000 && frames % 10 == 0) {
            double seconds = (System.currentTimeMillis() - startedAt) / 1000.0;
            listener.onProgress(frames, bytes, frames / Math.max(0.001, seconds));
        }
    }

    /** Encode one frame that arrived in a direct buffer (no byte[] copy). */
    public void encodeDirect(ByteBuffer yuv420p, long presentationTimeUs) throws IOException {
        if (surfaceMode) {
            frameSink.drawDirect(yuv420p, presentationTimeUs);
            frames++;
            if (System.currentTimeMillis() - startedAt >= 1000 && frames % 10 == 0) {
                double seconds = (System.currentTimeMillis() - startedAt) / 1000.0;
                listener.onProgress(frames, bytes, frames / Math.max(0.001, seconds));
            }
            return;
        }
        byte[] copy = new byte[yuv420p.remaining()];
        yuv420p.get(copy);
        encode(copy, presentationTimeUs);
    }

    private static void copyPlane(Image.Plane plane, byte[] source, int sourceOffset, int width, int height) {
        ByteBuffer buffer = plane.getBuffer();
        int rowStride = plane.getRowStride();
        int pixelStride = plane.getPixelStride();
        int base = buffer.position();
        if (pixelStride == 1) {
            // Planar plane: one bulk copy per row instead of one put per byte.
            for (int row = 0; row < height; row++) {
                int target = base + row * rowStride;
                if (target + width > buffer.capacity()) break;
                buffer.position(target);
                buffer.put(source, sourceOffset + row * width, width);
            }
            return;
        }
        // Interleaved plane (NV12/NV21 chroma): pick every pixelStride byte.
        for (int row = 0; row < height; row++) {
            int rowBase = base + row * rowStride;
            for (int col = 0; col < width; col++) {
                int target = rowBase + col * pixelStride;
                if (target < buffer.capacity()) buffer.put(target, source[sourceOffset + row * width + col]);
            }
        }
    }

    private void onFormat(MediaFormat format) throws IOException {
        if (muxerStarted) throw new IOException("the output format changed twice");
        trackIndex = muxer.addTrack(format);
        muxer.start();
        muxerStarted = true;
    }

    private void handleOutput(int index, MediaCodec.BufferInfo info) throws IOException {
        ByteBuffer buffer = codec.getOutputBuffer(index);
        if (buffer != null && info.size > 0 && (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0) {
            buffer.position(info.offset);
            buffer.limit(info.offset + info.size);
            if (muxerStarted) {
                muxer.writeSampleData(trackIndex, buffer, info);
                bytes += info.size;
            }
        }
        codec.releaseOutputBuffer(index, false);
        if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) endOfStream.countDown();
    }

    private void drain(boolean endOfStream) throws IOException {
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        int emptyPolls = 0;
        for (;;) {
            int outputIndex = codec.dequeueOutputBuffer(info, endOfStream ? 20_000 : 0);
            if (outputIndex == MediaCodec.INFO_TRY_AGAIN_LATER) {
                if (!endOfStream) return;
                // never wait forever for an end-of-stream flag
                emptyPolls += 1;
                if (emptyPolls % 100 == 0) {
                    listener.onInfo("waiting for end of stream (" + emptyPolls + " polls, " + bytes + " bytes so far)");
                }
                if (emptyPolls > 500) {
                    listener.onInfo("encoder did not report end of stream; closing");
                    return;
                }
            } else if (outputIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                if (muxerStarted) throw new IOException("the output format changed twice");
                trackIndex = muxer.addTrack(codec.getOutputFormat());
                muxer.start();
                muxerStarted = true;
            } else if (outputIndex >= 0) {
                ByteBuffer buffer = codec.getOutputBuffer(outputIndex);
                if (buffer != null && info.size > 0 && (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0) {
                    buffer.position(info.offset);
                    buffer.limit(info.offset + info.size);
                    if (muxerStarted) {
                        muxer.writeSampleData(trackIndex, buffer, info);
                        bytes += info.size;
                    }
                }
                codec.releaseOutputBuffer(outputIndex, false);
                if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) return;
            }
        }
    }

    /** Flush the remaining frames and finish the MP4. */
    public void finish() throws IOException {
        if (surfaceMode) {
            codec.signalEndOfInputStream();
            listener.onInfo("end of stream signalled after " + frames + " frames");
            if (asyncMode) {
                boolean waited;
                try {
                    waited = endOfStream.await(15, TimeUnit.SECONDS);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    waited = false;
                }
                if (!waited) listener.onInfo("no end of stream from the encoder; closing anyway");
                if (asyncError != null) listener.onInfo("encoder error: " + asyncError);
            } else {
                drain(true);
            }
            release();
            listener.onInfo("encoded " + frames + " frames, " + bytes + " bytes (surface input)");
            return;
        }
        int inputIndex = -1;
        for (int attempt = 0; attempt < 100 && inputIndex < 0; attempt++) {
            inputIndex = codec.dequeueInputBuffer(20_000);
            if (inputIndex < 0) drain(false);
        }
        if (inputIndex >= 0) {
            codec.queueInputBuffer(inputIndex, 0, 0, frames * 1_000_000L / 30, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
        } else {
            listener.onInfo("no input buffer for end of stream; flushing anyway");
        }
        drain(true);
        release();
        listener.onInfo("encoded " + frames + " frames, " + bytes + " bytes");
    }

    /** Release everything; safe to call more than once. */
    public void release() {
        if (frameSink != null) {
            frameSink.release();
            frameSink = null;
        }
        try {
            if (codec != null) {
                codec.stop();
                codec.release();
            }
        } catch (Exception ignored) {
            // the codec may already be gone
        }
        codec = null;
        try {
            if (muxer != null) {
                if (muxerStarted) muxer.stop();
                muxer.release();
                listener.onInfo("muxer closed (" + bytes + " bytes written)");
            }
        } catch (Exception ignored) {
            // the muxer may already be gone
        }
        muxer = null;
        muxerStarted = false;
    }

    public void abort() {
        release();
        if (outputFile != null) {
            //noinspection ResultOfMethodCallIgnored
            outputFile.delete();
        }
    }
}
