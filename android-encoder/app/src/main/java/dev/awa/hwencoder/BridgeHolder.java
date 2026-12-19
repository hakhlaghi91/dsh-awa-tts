package dev.awa.hwencoder;

/** The one running bridge server, shared by the activity and the service. */
public final class BridgeHolder {

    public static volatile EncoderServer server;

    private BridgeHolder() {
    }
}
