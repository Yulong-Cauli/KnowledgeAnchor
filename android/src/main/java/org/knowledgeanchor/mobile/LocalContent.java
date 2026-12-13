package org.knowledgeanchor.mobile;

import android.content.res.AssetManager;
import android.net.Uri;
import android.webkit.WebResourceResponse;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.Map;
import java.util.zip.GZIPInputStream;

final class LocalContent {
    static final String HOST = "appassets.androidplatform.net";
    static final String HOME = "https://" + HOST + "/";
    private static final int MAX_TEXT_BYTES = 8 * 1024 * 1024;
    private final AssetManager assets;
    private final SnapshotStore store;

    LocalContent(AssetManager assets, SnapshotStore store) {
        this.assets = assets;
        this.store = store;
    }

    static boolean isLocal(Uri uri) {
        return "https".equals(uri.getScheme()) && HOST.equals(uri.getHost()) && uri.getPort() == -1;
    }

    WebResourceResponse response(Uri uri) {
        if (!isLocal(uri)) return error(403, "Forbidden", "此资源需要外部浏览器");
        String path = uri.getPath();
        if (path == null) return error(404, "Not Found", "资源不存在");
        try {
            if (path.equals("/api/snapshot")) {
                SnapshotStore.Snapshot snapshot = store.current();
                return text("application/json", snapshot == null ? "null" : snapshot.metadata());
            }
            if (path.equals("/api/text") || path.equals("/api/resource")) return snapshotFile(uri, path);
            String asset = path.equals("/") ? "index.html" : path.substring(1);
            if (asset.contains("..") || asset.startsWith("/") || asset.startsWith("action/")) {
                return error(404, "Not Found", "资源不存在");
            }
            String mime = mime(asset);
            InputStream stream = assets.open(asset, AssetManager.ACCESS_STREAMING);
            return new WebResourceResponse(mime, mime.startsWith("text/") ? "UTF-8" : null,
                    200, "OK", Map.of("X-Content-Type-Options", "nosniff"), stream);
        } catch (IOException | IllegalArgumentException failure) {
            return error(404, "Not Found", "资料未随包或无法读取");
        }
    }

    private WebResourceResponse snapshotFile(Uri uri, String endpoint) throws IOException {
        SnapshotStore.Snapshot snapshot = store.current();
        String path = uri.getQueryParameter("path");
        if (path == null || snapshot == null) return error(404, "Not Found", "资料未随包");
        String expectedId = uri.getQueryParameter("id");
        if (expectedId != null && !snapshot.directory().getName().equals(expectedId)) {
            return error(409, "Conflict", "知识包已更新");
        }
        File file = snapshot.files().get(path);
        if (file == null) return error(404, "Not Found", "资料未随包");

        if (endpoint.equals("/api/resource")) {
            String mime = mime(path);
            if (!mime.startsWith("image/")) return error(404, "Not Found", "图片未随包或格式不受支持");
            return new WebResourceResponse(mime, null, 200, "OK",
                    Map.of("Cache-Control", "no-store", "X-Content-Type-Options", "nosniff"),
                    new FileInputStream(file));
        }
        if (!path.matches("(?i).+\\.(md|json|(?:jsonl|csv|tsv)(?:\\.gz)?|txt|log)$")) {
            return error(415, "Unsupported Media Type", "此附件不是可读文本");
        }
        if ("1".equals(uri.getQueryParameter("stream")) && path.endsWith(".md")) {
            return new WebResourceResponse("text/plain", "UTF-8", 200, "OK",
                    Map.of("Cache-Control", "no-store"), new FileInputStream(file));
        }
        try (InputStream data = new FileInputStream(file);
             InputStream stream = path.endsWith(".gz") ? new GZIPInputStream(data) : data) {
            byte[] bytes = stream.readNBytes(MAX_TEXT_BYTES + 1);
            boolean truncated = bytes.length > MAX_TEXT_BYTES;
            return new WebResourceResponse("text/plain", "UTF-8", 200, "OK",
                    Map.of("Cache-Control", "no-store", "X-KA-Truncated", truncated ? "1" : "0"),
                    new ByteArrayInputStream(bytes, 0, Math.min(bytes.length, MAX_TEXT_BYTES)));
        }
    }

    private static WebResourceResponse text(String mime, String body) {
        return new WebResourceResponse(mime, "UTF-8", 200, "OK", Map.of("Cache-Control", "no-store"),
                new ByteArrayInputStream(body.getBytes(StandardCharsets.UTF_8)));
    }

    private static WebResourceResponse error(int code, String status, String body) {
        return new WebResourceResponse("text/plain", "UTF-8", code, status, Map.of("Cache-Control", "no-store"),
                new ByteArrayInputStream(body.getBytes(StandardCharsets.UTF_8)));
    }

    static String mime(String path) {
        return switch (path.substring(path.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT)) {
            case "html" -> "text/html";
            case "css" -> "text/css";
            case "js", "mjs" -> "text/javascript";
            case "json" -> "application/json";
            case "woff2" -> "font/woff2";
            case "woff" -> "font/woff";
            case "ttf" -> "font/ttf";
            case "png" -> "image/png";
            case "jpeg", "jpg" -> "image/jpeg";
            case "gif" -> "image/gif";
            case "svg" -> "image/svg+xml";
            case "webp" -> "image/webp";
            case "avif" -> "image/avif";
            case "bmp" -> "image/bmp";
            default -> "text/plain";
        };
    }
}
