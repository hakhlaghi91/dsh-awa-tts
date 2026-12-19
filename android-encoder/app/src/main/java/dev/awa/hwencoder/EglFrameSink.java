package dev.awa.hwencoder;

import android.opengl.EGL14;
import android.opengl.EGLConfig;
import android.opengl.EGLContext;
import android.opengl.EGLDisplay;
import android.opengl.EGLSurface;
import android.opengl.EGLExt;
import android.opengl.GLES11Ext;
import android.opengl.GLES20;
import android.view.Surface;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;

/**
 * Draws YUV420 planar frames into the encoder's input Surface with OpenGL ES 2.
 *
 * The three planes are uploaded as luminance textures (one memcpy each) and the
 * YUV to RGB conversion runs in the fragment shader, so a frame never has to be
 * copied into a MediaCodec byte buffer by the CPU.
 */
public final class EglFrameSink {

    private static final String VERTEX_SHADER =
            "attribute vec4 aPosition;\n" +
            "attribute vec2 aTexCoord;\n" +
            "varying vec2 vTexCoord;\n" +
            "void main() {\n" +
            "  gl_Position = aPosition;\n" +
            "  vTexCoord = aTexCoord;\n" +
            "}\n";

    private static final String FRAGMENT_SHADER =
            "precision mediump float;\n" +
            "varying vec2 vTexCoord;\n" +
            "uniform sampler2D texY;\n" +
            "uniform sampler2D texU;\n" +
            "uniform sampler2D texV;\n" +
            "void main() {\n" +
            "  float y = texture2D(texY, vTexCoord).r;\n" +
            "  float u = texture2D(texU, vTexCoord).r;\n" +
            "  float v = texture2D(texV, vTexCoord).r;\n" +
            "  y = (y - 0.0625) * 1.164;\n" +
            "  float r = y + 1.596 * (v - 0.5);\n" +
            "  float g = y - 0.813 * (v - 0.5) - 0.391 * (u - 0.5);\n" +
            "  float b = y + 2.018 * (u - 0.5);\n" +
            "  gl_FragColor = vec4(r, g, b, 1.0);\n" +
            "}\n";

    private static final String OES_VERTEX_SHADER =
            "attribute vec4 aPosition;\n" +
            "attribute vec2 aTexCoord;\n" +
            "uniform mat4 texMatrix;\n" +
            "varying vec2 vTexCoord;\n" +
            "void main() {\n" +
            "  gl_Position = aPosition;\n" +
            "  vTexCoord = (texMatrix * vec4(aTexCoord, 0.0, 1.0)).xy;\n" +
            "}\n";

    private static final String OES_FRAGMENT_SHADER =
            "#extension GL_OES_EGL_image_external : require\n" +
            "precision mediump float;\n" +
            "varying vec2 vTexCoord;\n" +
            "uniform samplerExternalOES tex;\n" +
            "void main() {\n" +
            "  gl_FragColor = texture2D(tex, vTexCoord);\n" +
            "}\n";

    private final int width;
    private final int height;
    private int oesTexture;
    private int oesProgram;
    private int oesPositionLocation;
    private int oesTexCoordLocation;
    private int oesTexMatrixLocation;
    private EGLDisplay display = EGL14.EGL_NO_DISPLAY;
    private EGLContext context = EGL14.EGL_NO_CONTEXT;
    private EGLSurface surface = EGL14.EGL_NO_SURFACE;
    private int program;
    private int textureY;
    private int textureU;
    private int textureV;
    private int positionLocation;
    private int texCoordLocation;
    private int texYLocation;
    private int texULocation;
    private int texVLocation;
    private FloatBuffer vertices;

    public EglFrameSink(Surface encoderSurface, int width, int height) {
        this.width = width;
        this.height = height;
        display = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY);
        int[] version = new int[2];
        if (!EGL14.eglInitialize(display, version, 0, version, 1)) {
            throw new IllegalStateException("cannot initialise EGL");
        }
        int[] configAttributes = {
                EGL14.EGL_RED_SIZE, 8,
                EGL14.EGL_GREEN_SIZE, 8,
                EGL14.EGL_BLUE_SIZE, 8,
                EGL14.EGL_ALPHA_SIZE, 8,
                EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT,
                EGL14.EGL_NONE,
        };
        EGLConfig[] configs = new EGLConfig[1];
        int[] configCount = new int[1];
        EGL14.eglChooseConfig(display, configAttributes, 0, configs, 0, 1, configCount, 0);
        if (configCount[0] == 0) throw new IllegalStateException("no EGL config");
        int[] contextAttributes = {EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE};
        context = EGL14.eglCreateContext(display, configs[0], EGL14.EGL_NO_CONTEXT, contextAttributes, 0);
        int[] surfaceAttributes = {EGL14.EGL_NONE};
        surface = EGL14.eglCreateWindowSurface(display, configs[0], encoderSurface, surfaceAttributes, 0);
        if (surface == EGL14.EGL_NO_SURFACE) throw new IllegalStateException("cannot create the encoder surface");
        if (!EGL14.eglMakeCurrent(display, surface, surface, context)) {
            throw new IllegalStateException("cannot make the EGL context current");
        }

        program = buildProgram(VERTEX_SHADER, FRAGMENT_SHADER);
        positionLocation = GLES20.glGetAttribLocation(program, "aPosition");
        texCoordLocation = GLES20.glGetAttribLocation(program, "aTexCoord");
        textureY = createTexture("texY", width, height);
        textureU = createTexture("texU", width / 2, height / 2);
        textureV = createTexture("texV", width / 2, height / 2);
        oesProgram = buildProgram(OES_VERTEX_SHADER, OES_FRAGMENT_SHADER);
        oesPositionLocation = GLES20.glGetAttribLocation(oesProgram, "aPosition");
        oesTexCoordLocation = GLES20.glGetAttribLocation(oesProgram, "aTexCoord");
        oesTexMatrixLocation = GLES20.glGetUniformLocation(oesProgram, "texMatrix");
        int[] oesTextures = new int[1];
        GLES20.glGenTextures(1, oesTextures, 0);
        oesTexture = oesTextures[0];
        GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, oesTexture);
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR);
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR);
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE);
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE);
        texYLocation = GLES20.glGetUniformLocation(program, "texY");
        texULocation = GLES20.glGetUniformLocation(program, "texU");
        texVLocation = GLES20.glGetUniformLocation(program, "texV");

        // A full screen triangle strip; v = 0 is the top row of the frame.
        float[] quad = {
                -1f, -1f, 0f, 1f,
                1f, -1f, 1f, 1f,
                -1f, 1f, 0f, 0f,
                1f, 1f, 1f, 0f,
        };
        vertices = ByteBuffer.allocateDirect(quad.length * 4)
                .order(ByteOrder.nativeOrder())
                .asFloatBuffer();
        vertices.put(quad).position(0);
    }

    private static int createTexture(String uniformName, int width, int height) {
        int[] textures = new int[1];
        GLES20.glGenTextures(1, textures, 0);
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, textures[0]);
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR);
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR);
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE);
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE);
        // Storage once; every frame after this is a glTexSubImage2D.
        GLES20.glTexImage2D(
                GLES20.GL_TEXTURE_2D, 0, GLES20.GL_LUMINANCE, width, height, 0,
                GLES20.GL_LUMINANCE, GLES20.GL_UNSIGNED_BYTE, null);
        return textures[0];
    }

    private static int compile(int type, String source) {
        int shader = GLES20.glCreateShader(type);
        GLES20.glShaderSource(shader, source);
        GLES20.glCompileShader(shader);
        int[] status = new int[1];
        GLES20.glGetShaderiv(shader, GLES20.GL_COMPILE_STATUS, status, 0);
        if (status[0] == 0) {
            String log = GLES20.glGetShaderInfoLog(shader);
            GLES20.glDeleteShader(shader);
            throw new IllegalStateException("shader compile failed: " + log);
        }
        return shader;
    }

    private static int buildProgram(String vertexSource, String fragmentSource) {
        int vertex = compile(GLES20.GL_VERTEX_SHADER, vertexSource);
        int fragment = compile(GLES20.GL_FRAGMENT_SHADER, fragmentSource);
        int program = GLES20.glCreateProgram();
        GLES20.glAttachShader(program, vertex);
        GLES20.glAttachShader(program, fragment);
        GLES20.glLinkProgram(program);
        int[] status = new int[1];
        GLES20.glGetProgramiv(program, GLES20.GL_LINK_STATUS, status, 0);
        if (status[0] == 0) {
            String log = GLES20.glGetProgramInfoLog(program);
            GLES20.glDeleteProgram(program);
            throw new IllegalStateException("program link failed: " + log);
        }
        GLES20.glDeleteShader(vertex);
        GLES20.glDeleteShader(fragment);
        return program;
    }

    private void upload(int texture, byte[] data, int offset, int planeWidth, int planeHeight) {
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, texture);
        GLES20.glPixelStorei(GLES20.GL_UNPACK_ALIGNMENT, 1);
        GLES20.glTexSubImage2D(
                GLES20.GL_TEXTURE_2D, 0, 0, 0, planeWidth, planeHeight,
                GLES20.GL_LUMINANCE, GLES20.GL_UNSIGNED_BYTE,
                ByteBuffer.wrap(data, offset, planeWidth * planeHeight));
    }

    /** Upload one plane straight from the direct frame buffer (no copy). */
    private void uploadDirect(int texture, ByteBuffer frame, int offset, int planeWidth, int planeHeight) {
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, texture);
        GLES20.glPixelStorei(GLES20.GL_UNPACK_ALIGNMENT, 1);
        int limit = frame.limit();
        frame.position(offset).limit(offset + planeWidth * planeHeight);
        GLES20.glTexSubImage2D(
                GLES20.GL_TEXTURE_2D, 0, 0, 0, planeWidth, planeHeight,
                GLES20.GL_LUMINANCE, GLES20.GL_UNSIGNED_BYTE, frame);
        frame.limit(limit).position(0);
    }

    /** The external texture a SurfaceTexture writes the decoded frames into. */
    public int externalTextureId() {
        return oesTexture;
    }

    /** Draw the decoded frame from the external texture (zero CPU copy). */
    public void drawExternal(float[] textureMatrix, long presentationTimeUs) {
        GLES20.glViewport(0, 0, width, height);
        GLES20.glUseProgram(oesProgram);
        GLES20.glActiveTexture(GLES20.GL_TEXTURE0);
        GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, oesTexture);
        GLES20.glUniform1i(GLES20.glGetUniformLocation(oesProgram, "tex"), 0);
        GLES20.glUniformMatrix4fv(oesTexMatrixLocation, 1, false, textureMatrix, 0);
        vertices.position(0);
        GLES20.glVertexAttribPointer(oesPositionLocation, 2, GLES20.GL_FLOAT, false, 16, vertices);
        GLES20.glEnableVertexAttribArray(oesPositionLocation);
        vertices.position(2);
        GLES20.glVertexAttribPointer(oesTexCoordLocation, 2, GLES20.GL_FLOAT, false, 16, vertices);
        GLES20.glEnableVertexAttribArray(oesTexCoordLocation);
        GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4);
        EGLExt.eglPresentationTimeANDROID(display, surface, presentationTimeUs * 1000L);
        if (!EGL14.eglSwapBuffers(display, surface)) {
            throw new IllegalStateException("eglSwapBuffers failed");
        }
    }

    /** Upload one YUV420 planar frame held in a direct buffer and present it. */
    public void drawDirect(ByteBuffer yuv420p, long presentationTimeUs) {
        int base = yuv420p.position();
        int chromaSize = (width / 2) * (height / 2);
        uploadDirect(textureY, yuv420p, base, width, height);
        uploadDirect(textureU, yuv420p, base + width * height, width / 2, height / 2);
        uploadDirect(textureV, yuv420p, base + width * height + chromaSize, width / 2, height / 2);
        present(presentationTimeUs);
    }

    /** Upload one YUV420 planar frame and present it to the encoder. */
    public void draw(byte[] yuv420p, long presentationTimeUs) {
        upload(textureY, yuv420p, 0, width, height);
        upload(textureU, yuv420p, width * height, width / 2, height / 2);
        upload(textureV, yuv420p, width * height + (width / 2) * (height / 2), width / 2, height / 2);
        present(presentationTimeUs);
    }

    /** The draw call itself: textures are bound, the quad goes to the encoder. */
    private void present(long presentationTimeUs) {
        GLES20.glViewport(0, 0, width, height);
        GLES20.glUseProgram(program);

        GLES20.glActiveTexture(GLES20.GL_TEXTURE0);
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, textureY);
        GLES20.glUniform1i(texYLocation, 0);
        GLES20.glActiveTexture(GLES20.GL_TEXTURE1);
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, textureU);
        GLES20.glUniform1i(texULocation, 1);
        GLES20.glActiveTexture(GLES20.GL_TEXTURE2);
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, textureV);
        GLES20.glUniform1i(texVLocation, 2);

        vertices.position(0);
        GLES20.glVertexAttribPointer(positionLocation, 2, GLES20.GL_FLOAT, false, 16, vertices);
        GLES20.glEnableVertexAttribArray(positionLocation);
        vertices.position(2);
        GLES20.glVertexAttribPointer(texCoordLocation, 2, GLES20.GL_FLOAT, false, 16, vertices);
        GLES20.glEnableVertexAttribArray(texCoordLocation);

        GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4);
        // No glFinish: eglSwapBuffers already hands the frame to the encoder.
        EGLExt.eglPresentationTimeANDROID(display, surface, presentationTimeUs * 1000L);
        if (!EGL14.eglSwapBuffers(display, surface)) {
            throw new IllegalStateException("eglSwapBuffers failed");
        }
    }

    public void release() {
        if (display != EGL14.EGL_NO_DISPLAY) {
            EGL14.eglMakeCurrent(display, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT);
            EGL14.eglDestroySurface(display, surface);
            EGL14.eglDestroyContext(display, context);
            EGL14.eglReleaseThread();
            EGL14.eglTerminate(display);
        }
        display = EGL14.EGL_NO_DISPLAY;
        context = EGL14.EGL_NO_CONTEXT;
        surface = EGL14.EGL_NO_SURFACE;
    }
}
