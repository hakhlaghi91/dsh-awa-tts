package dev.awa.hwencoder;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.Typeface;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.io.IOException;
import java.security.SecureRandom;

/**
 * One screen: the bridge server, the encoder inventory, live progress and a
 * cancel button. The server only runs while this activity is alive, so there is
 * no background daemon.
 */
public class MainActivity extends Activity implements EncoderServer.Listener {

    private EncoderServer server;
    private TextView statusView;
    private TextView sessionView;
    private TextView progressView;
    private TextView encodersView;
    private Button cancelButton;
    private Button bridgeButton;
    private boolean bridgeRunning = true;
    private String token;
    private long sessionStartedAt = 0;
    private int sessionFrames = 0;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        token = randomToken();
        if (android.os.Build.VERSION.SDK_INT >= 33
                && checkSelfPermission("android.permission.POST_NOTIFICATIONS")
                        != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] {"android.permission.POST_NOTIFICATIONS"}, 1);
        }
        setContentView(buildUi());
        startServer();
        showEncoders();
    }

    private String randomToken() {
        byte[] bytes = new byte[6];
        new SecureRandom().nextBytes(bytes);
        StringBuilder builder = new StringBuilder();
        for (byte value : bytes) builder.append(String.format("%02x", value));
        return builder.toString();
    }

    private View buildUi() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        root.setPadding(28, 28, 28, 28);
        root.setBackgroundColor(Color.WHITE);

        TextView title = text("Awa HW Encoder", 20, Color.parseColor("#111827"));
        title.setTypeface(Typeface.DEFAULT_BOLD);
        root.addView(title);

        TextView subtitle = text("پل انکودر سخت‌افزاری برای ویرایشگر آوا", 13, Color.parseColor("#4b5563"));
        root.addView(subtitle);

        statusView = text("starting…", 14, Color.parseColor("#047857"));
        statusView.setPadding(0, 18, 0, 6);
        root.addView(statusView);

        TextView tokenLabel = text("توکن اتصال (خودکار به ویرایشگر اعلام می‌شود)", 12, Color.parseColor("#6b7280"));
        tokenLabel.setPadding(0, 10, 0, 2);
        root.addView(tokenLabel);

        TextView tokenView = text(token, 22, Color.parseColor("#111827"));
        tokenView.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        tokenView.setTextIsSelectable(true);
        tokenView.setPadding(0, 0, 0, 6);
        root.addView(tokenView);

        Button copyButton = new Button(this);
        copyButton.setText("کپی توکن");
        copyButton.setOnClickListener(v -> {
            ClipboardManager clipboard = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
            clipboard.setPrimaryClip(ClipData.newPlainText("awa token", token));
            statusView.setText("توکن کپی شد");
        });
        root.addView(copyButton);

        sessionView = text("نشستی در جریان نیست", 13, Color.parseColor("#4b5563"));
        root.addView(sessionView);

        progressView = text("", 13, Color.parseColor("#111827"));
        progressView.setPadding(0, 8, 0, 8);
        root.addView(progressView);

        bridgeButton = new Button(this);
        bridgeButton.setText("توقف سرور");
        bridgeButton.setOnClickListener(v -> toggleBridge());
        root.addView(bridgeButton);

        cancelButton = new Button(this);
        cancelButton.setText("لغو عملیات");
        cancelButton.setEnabled(false);
        cancelButton.setOnClickListener(v -> {
            if (server != null) server.cancelCurrentJobs();
        });
        root.addView(cancelButton);

        TextView listTitle = text("انکودرهای ویدیوی دستگاه", 15, Color.parseColor("#111827"));
        listTitle.setPadding(0, 24, 0, 6);
        listTitle.setTypeface(Typeface.DEFAULT_BOLD);
        root.addView(listTitle);

        encodersView = text("در حال شناسایی…", 12, Color.parseColor("#374151"));
        root.addView(encodersView);

        ScrollView scroll = new ScrollView(this);
        scroll.addView(root);
        return scroll;
    }

    private TextView text(String value, int sizeSp, int color) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(sizeSp);
        view.setTextColor(color);
        view.setGravity(Gravity.START);
        return view;
    }

    private void toggleBridge() {
        if (bridgeRunning) {
            server.stop();
            BridgeHolder.server = null;
            EncoderService.stop(this);
            bridgeRunning = false;
            bridgeButton.setText("شروع سرور");
            statusView.setText("سرور متوقف شد");
        } else {
            startServer();
            EncoderService.start(this);
            bridgeRunning = server != null;
            bridgeButton.setText("توقف سرور");
        }
    }

    private void startServer() {
        if (server != null) return;
        try {
            server = new EncoderServer(this, token, EncoderServer.DEFAULT_PORT, getCacheDir());
            BridgeHolder.server = server;
            server.start();
            announceToEditor();
        } catch (IOException error) {
            statusView.setText("خطا در راه‌اندازی سرور: " + error.getMessage());
            statusView.setTextColor(Color.parseColor("#b91c1c"));
        }
    }

    /**
     * Best effort: tell the editor on 127.0.0.1:8899 which token and port this
     * app is using, so nobody has to type the token by hand. The app keeps
     * working when the editor is not running.
     */
    private void announceToEditor() {
        new Thread(() -> {
            java.net.HttpURLConnection connection = null;
            try {
                java.net.URL url = new java.net.URL("http://127.0.0.1:8899/api/video/hw-encoder/announce");
                connection = (java.net.HttpURLConnection) url.openConnection();
                connection.setConnectTimeout(1500);
                connection.setReadTimeout(1500);
                connection.setRequestMethod("POST");
                connection.setDoOutput(true);
                connection.setRequestProperty("content-type", "application/json");
                org.json.JSONObject payload = new org.json.JSONObject();
                payload.put("token", token);
                payload.put("port", EncoderServer.DEFAULT_PORT);
                connection.getOutputStream().write(payload.toString().getBytes("UTF-8"));
                int code = connection.getResponseCode();
                int finalCode = code;
                runOnUiThread(() -> statusView.setText("اتصال به ویرایشگر: " + (finalCode < 400 ? "اعلام شد" : "خطا " + finalCode)));
            } catch (Exception error) {
                runOnUiThread(() -> statusView.setText("ویرایشگر در دسترس نیست؛ توکن را دستی وارد کن"));
            } finally {
                if (connection != null) connection.disconnect();
            }
        }, "awa-encoder-announce").start();
    }

    private void showEncoders() {
        new Thread(() -> {
            try {
                StringBuilder builder = new StringBuilder();
                for (CodecCatalog.Entry entry : CodecCatalog.videoEncoders()) {
                    builder.append(entry.hardwareAccelerated ? "⚡ " : "• ")
                            .append(entry.name)
                            .append(entry.h264 ? "  H.264" : "")
                            .append(entry.hevc ? "  H.265" : "")
                            .append(entry.maxWidth > 0 ? "  ≤" + entry.maxWidth + "x" + entry.maxHeight : "")
                            .append("\\n");
                }
                String value = builder.length() == 0 ? "انکودری پیدا نشد" : builder.toString();
                runOnUiThread(() -> encodersView.setText(value));
            } catch (Exception error) {
                runOnUiThread(() -> encodersView.setText("خطا: " + error.getMessage()));
            }
        }, "awa-encoder-catalog").start();
    }

    @Override
    public void onStatus(String message) {
        runOnUiThread(() -> statusView.setText(message));
    }

    @Override
    public void onSessionCount(int count) {
        runOnUiThread(() -> {
            cancelButton.setEnabled(count > 0);
            if (count > 0) {
                if (sessionStartedAt == 0) sessionStartedAt = System.currentTimeMillis();
                sessionView.setText(count + " نشست فعال");
            } else {
                sessionStartedAt = 0;
                sessionView.setText("نشستی در جریان نیست");
            }
        });
    }

    @Override
    public void onProgress(long frames, long bytes, double fps) {
        sessionFrames = (int) frames;
        runOnUiThread(() -> {
            long elapsed = Math.max(1, System.currentTimeMillis() - sessionStartedAt) / 1000;
            progressView.setText(
                    frames + " فریم · " + bytes / 1024 + " KB · " + fps + " fps · "
                            + elapsed + " ثانیه");
        });
    }

    @Override
    protected void onStart() {
        super.onStart();
        // Keep the process alive while the app is open, even if it is sent to
        // the background during a render; it stops when the activity is gone.
        EncoderService.start(this);
    }

    @Override
    protected void onDestroy() {
        if (server != null) server.stop();
        BridgeHolder.server = null;
        EncoderService.stop(this);
        super.onDestroy();
    }
}
