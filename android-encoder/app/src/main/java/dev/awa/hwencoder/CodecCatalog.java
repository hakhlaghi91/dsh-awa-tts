package dev.awa.hwencoder;

import android.media.MediaCodecInfo;
import android.media.MediaCodecList;
import android.media.MediaFormat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/** Enumerates the device's video encoders and their real declared capabilities. */
public final class CodecCatalog {

    private CodecCatalog() {
    }

    /** One encoder with the capabilities that matter for this bridge. */
    public static final class Entry {
        public final String name;
        public final boolean hardwareAccelerated;
        public final boolean vendor;
        public final boolean h264;
        public final boolean hevc;
        public int maxWidth = 0;
        public int maxHeight = 0;
        public int maxBitrate = 0;
        public int minFps = 0;
        public int maxFps = 0;
        public String profiles = "";

        Entry(String name, boolean hardwareAccelerated, boolean vendor, boolean h264, boolean hevc) {
            this.name = name;
            this.hardwareAccelerated = hardwareAccelerated;
            this.vendor = vendor;
            this.h264 = h264;
            this.hevc = hevc;
        }

        public JSONObject toJson() throws Exception {
            JSONObject json = new JSONObject();
            json.put("name", name);
            json.put("hardware", hardwareAccelerated);
            json.put("vendor", vendor);
            json.put("h264", h264);
            json.put("hevc", hevc);
            json.put("maxWidth", maxWidth);
            json.put("maxHeight", maxHeight);
            json.put("maxBitrate", maxBitrate);
            json.put("minFps", minFps);
            json.put("maxFps", maxFps);
            json.put("profiles", profiles);
            return json;
        }
    }

    private static void readCapabilities(Entry entry, MediaCodecInfo info, String mime) {
        try {
            MediaCodecInfo.CodecCapabilities caps = info.getCapabilitiesForType(mime);
            MediaCodecInfo.VideoCapabilities video = caps.getVideoCapabilities();
            if (video != null) {
                android.util.Range<Integer> width = video.getSupportedWidths();
                android.util.Range<Integer> height = video.getSupportedHeights();
                entry.maxWidth = Math.max(entry.maxWidth, width.getUpper());
                entry.maxHeight = Math.max(entry.maxHeight, height.getUpper());
                entry.maxBitrate = Math.max(entry.maxBitrate, video.getBitrateRange().getUpper());
                entry.minFps = Math.max(entry.minFps, video.getSupportedFrameRates().getLower());
                entry.maxFps = Math.max(entry.maxFps, video.getSupportedFrameRates().getUpper());
            }
            List<String> names = new ArrayList<>();
            for (MediaCodecInfo.CodecProfileLevel level : caps.profileLevels) {
                names.add(profileName(mime, level.profile) + "/L" + level.level);
            }
            if (!names.isEmpty()) {
                entry.profiles = String.join(",", names.subList(0, Math.min(6, names.size())));
            }
        } catch (Exception ignored) {
            // an encoder that cannot describe one mime type simply keeps defaults
        }
    }

    private static String profileName(String mime, int profile) {
        if (MediaFormat.MIMETYPE_VIDEO_AVC.equals(mime)) {
            switch (profile) {
                case MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline: return "baseline";
                case MediaCodecInfo.CodecProfileLevel.AVCProfileMain: return "main";
                case MediaCodecInfo.CodecProfileLevel.AVCProfileHigh: return "high";
                default: return "p" + profile;
            }
        }
        switch (profile) {
            case MediaCodecInfo.CodecProfileLevel.HEVCProfileMain: return "main";
            case MediaCodecInfo.CodecProfileLevel.HEVCProfileMain10: return "main10";
            default: return "p" + profile;
        }
    }

    /** All encoders that can produce H.264 or H.265, hardware first. */
    public static List<Entry> videoEncoders() {
        List<Entry> entries = new ArrayList<>();
        for (MediaCodecInfo info : new MediaCodecList(MediaCodecList.REGULAR_CODECS).getCodecInfos()) {
            if (!info.isEncoder()) continue;
            boolean h264 = false;
            boolean hevc = false;
            for (String type : info.getSupportedTypes()) {
                if (MediaFormat.MIMETYPE_VIDEO_AVC.equalsIgnoreCase(type)) h264 = true;
                if (MediaFormat.MIMETYPE_VIDEO_HEVC.equalsIgnoreCase(type)) hevc = true;
            }
            if (!h264 && !hevc) continue;
            Entry entry = new Entry(info.getName(), info.isHardwareAccelerated(), info.isVendor(), h264, hevc);
            if (h264) readCapabilities(entry, info, MediaFormat.MIMETYPE_VIDEO_AVC);
            if (hevc) readCapabilities(entry, info, MediaFormat.MIMETYPE_VIDEO_HEVC);
            entries.add(entry);
        }
        entries.sort((a, b) -> Boolean.compare(b.hardwareAccelerated, a.hardwareAccelerated));
        return entries;
    }

    public static JSONArray videoEncodersJson() throws Exception {
        JSONArray array = new JSONArray();
        for (Entry entry : videoEncoders()) array.put(entry.toJson());
        return array;
    }
}
