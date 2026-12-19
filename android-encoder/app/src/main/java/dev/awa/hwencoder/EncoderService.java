package dev.awa.hwencoder;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.IBinder;

/**
 * Keeps the app alive while a render is running.
 *
 * It is started when the first encoder session begins and stopped when the
 * last one ends, so no permanent daemon exists: the notification is the
 * visible sign of an active job.
 */
public class EncoderService extends Service {

    private static final String CHANNEL_ID = "encoder";
    private static final int NOTIFICATION_ID = 1;
    /** The notification's stop button. */
    public static final String ACTION_STOP = "dev.awa.hwencoder.STOP";

    public static void start(Context context) {
        Intent intent = new Intent(context, EncoderService.class);
        context.startForegroundService(intent);
    }

    public static void stop(Context context) {
        context.stopService(new Intent(context, EncoderService.class));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            EncoderServer server = BridgeHolder.server;
            if (server != null) server.stop();
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
            return START_NOT_STICKY;
        }
        NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "Encoder", NotificationManager.IMPORTANCE_LOW);
        manager.createNotificationChannel(channel);
        Intent stopIntent = new Intent(this, EncoderService.class).setAction(ACTION_STOP);
        PendingIntent stopPending = PendingIntent.getService(
                this, 0, stopIntent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification notification = new Notification.Builder(this, CHANNEL_ID)
                .setContentTitle("Awa HW Encoder")
                .setContentText("پل انکودر فعال است")
                .setSmallIcon(android.R.drawable.ic_media_play)
                .setOngoing(true)
                .addAction(new Notification.Action.Builder(
                        null, "توقف", stopPending).build())
                .build();
        startForeground(NOTIFICATION_ID, notification);
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
