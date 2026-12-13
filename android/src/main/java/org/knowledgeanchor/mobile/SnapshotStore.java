package org.knowledgeanchor.mobile;

import android.util.AtomicFile;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Enumeration;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Pattern;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

final class SnapshotStore {
    static final long MAX_BYTES = 512L * 1024 * 1024;
    private static final int MAX_ENTRIES = 5000;
    private static final int MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
    private static final Pattern CLAIM = Pattern.compile("^claims/claim-[a-z][a-z0-9-]*\\.md$");
    private static final Pattern LIBRARY = Pattern.compile("(?i)^library/.+\\.(md|pdf|png|jpe?g|gif|svg|webp|avif|bmp)$");
    private static final Pattern FIGURE = Pattern.compile("(?i)^experiments/[^/]+/(?:[^/]+/)*figures/[^/]+\\.(png|jpe?g|gif|svg|webp|avif|bmp)$");
    private static final Pattern REPORT = Pattern.compile("(?i)^RESULTS(?:[-_].+)?\\.md$");
    private static final Pattern RESULT = Pattern.compile("(?i)\\.(md|json|(?:jsonl|csv|tsv)(?:\\.gz)?|txt|log)$");
    private static final Pattern PRIVATE_DIR = Pattern.compile("(?i)^(data|datasets?|checkpoints?)$");
    private static final Pattern UNSAFE_PATH = Pattern.compile("[\\x00-\\x1f\\x7f<>:\"|?*\\\\]");
    private static final Pattern RESERVED = Pattern.compile("(?i)^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\\..*)?$");
    private static final Pattern SNAPSHOT_ID = Pattern.compile("[a-f0-9-]{36}");
    private static final Pattern SHA256 = Pattern.compile("[0-9a-f]{64}");

    record Snapshot(File directory, String metadata, Map<String, File> files) {}
    interface PackageInput { InputStream open() throws IOException; }

    private static SnapshotStore instance;

    static synchronized SnapshotStore at(File root) {
        if (instance == null) instance = new SnapshotStore(root);
        return instance;
    }

    private final File root;
    private final AtomicFile pointer;
    private volatile Snapshot current;

    private SnapshotStore(File root) {
        this.root = root;
        this.pointer = new AtomicFile(new File(root, "current"));
        try {
            if (pointer.getBaseFile().exists()) {
                String id = new String(pointer.readFully(), StandardCharsets.UTF_8).trim();
                if (!SNAPSHOT_ID.matcher(id).matches()) throw new IOException("无效的本地快照编号");
                File directory = new File(root, id);
                String metadata = new String(Files.readAllBytes(new File(directory, "index.json").toPath()), StandardCharsets.UTF_8);
                current = restore(directory, metadata);
            }
            cleanup(root, current == null ? null : current.directory());
        } catch (IOException | JSONException error) {
            // Preserve local files on a failed restore so the next import can recover.
            Log.w("KnowledgeAnchor", "Cannot restore snapshot", error);
        }
    }

    Snapshot current() { return current; }

    synchronized void importPackage(PackageInput source, String name) throws IOException, JSONException {
        Files.createDirectories(root.toPath());
        File staged = Files.createDirectory(new File(root, UUID.randomUUID().toString()).toPath()).toFile();
        File upload = new File(staged, "upload.zip");
        boolean published = false;
        try {
            try (InputStream raw = source.open(); OutputStream out = new FileOutputStream(upload)) {
                if (raw == null) throw new IOException("无法打开所选文件");
                copyBounded(raw, out, MAX_BYTES, null, null, "分享包超过 512 MiB");
            }
            Snapshot snapshot;
            try (ZipFile zip = new ZipFile(upload, StandardCharsets.UTF_8)) {
                snapshot = validateAndExtract(zip, staged, name);
            }
            Files.delete(upload.toPath());
            writePointer(staged.getName());
            current = snapshot;
            published = true;
            cleanup(root, staged);
        } finally {
            if (!published) cleanup(staged, null);
        }
    }

    private Snapshot validateAndExtract(ZipFile zip, File staged, String name) throws IOException, JSONException {
        if (zip.size() > MAX_ENTRIES + 1) throw new IOException("分享包文件数超过上限");
        Map<String, ZipEntry> entries = new LinkedHashMap<>();
        Set<String> folded = new HashSet<>();
        Enumeration<? extends ZipEntry> all = zip.entries();
        while (all.hasMoreElements()) {
            ZipEntry entry = all.nextElement();
            String path = entry.getName();
            if (entry.isDirectory() || !safePath(path)) throw new IOException("非法的包内路径：" + path);
            if (!folded.add(path.toLowerCase(Locale.ROOT))) throw new IOException("重复的包内路径：" + path);
            entries.put(path, entry);
        }

        ZipEntry manifestEntry = entries.remove("manifest.json");
        if (manifestEntry == null) throw new IOException("分享包缺少 manifest.json");
        String manifestText;
        try (InputStream stream = zip.getInputStream(manifestEntry)) {
            byte[] bytes = stream.readNBytes(MAX_MANIFEST_BYTES + 1);
            if (bytes.length > MAX_MANIFEST_BYTES) throw new IOException("分享包清单超过大小上限");
            CRC32 crc = new CRC32();
            crc.update(bytes);
            if (bytes.length != manifestEntry.getSize() || crc.getValue() != manifestEntry.getCrc()) {
                throw new IOException("分享包清单校验失败");
            }
            manifestText = new String(bytes, StandardCharsets.UTF_8);
        }
        JSONObject manifest = new JSONObject(manifestText);
        if (!"knowledgeanchor-share".equals(manifest.optString("format"))) {
            throw new IOException("请选择 KnowledgeAnchor 导出的 .ka 文件");
        }
        if (!(manifest.opt("version") instanceof Number version) || version.doubleValue() != 1) {
            throw new IOException("此版本只支持 .ka v1 分享包");
        }
        JSONArray list = manifest.getJSONArray("files");
        if (list.length() != entries.size()) throw new IOException("文件数量与分享包清单不一致");

        long total = 0;
        Map<String, File> files = new LinkedHashMap<>();
        JSONArray paths = new JSONArray();
        for (int i = 0; i < list.length(); i++) {
            JSONObject info = list.getJSONObject(i);
            String path = info.getString("path");
            ZipEntry entry = entries.remove(path);
            Object bytes = info.opt("bytes");
            String hash = info.getString("sha256");
            if (entry == null || !supportedPath(path) || !(bytes instanceof Number length)
                    || length.doubleValue() != length.longValue() || length.longValue() < 0
                    || !SHA256.matcher(hash).matches()) {
                throw new IOException("文件清单条目无效：" + path);
            }
            long size = length.longValue();
            if (size > MAX_BYTES - total) throw new IOException("解压后总大小超过 512 MiB");
            if (entry.getSize() != size) throw new IOException("文件大小与清单不一致：" + path);

            // Store each item under an internal name. Archive paths are lookup keys only.
            File file = new File(staged, i + ".item");
            MessageDigest digest = sha256();
            CRC32 crc = new CRC32();
            try (InputStream stream = zip.getInputStream(entry); OutputStream output = new FileOutputStream(file)) {
                long actual = copyBounded(stream, output, size, digest, crc, "文件解压大小超出清单：" + path);
                if (actual != size || crc.getValue() != entry.getCrc()
                        || !HexFormat.of().formatHex(digest.digest()).equals(hash)) {
                    throw new IOException("文件内容校验失败：" + path);
                }
            }
            files.put(path, file);
            paths.put(path);
            total += size;
        }
        JSONArray items = manifest.getJSONArray("items");
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.getJSONObject(i);
            String path = item.getString("path");
            String type = item.getString("type");
            boolean listed = files.containsKey(path);
            if (!listed || !("note".equals(type) && path.startsWith("library/") && path.endsWith(".md")
                    || "claim".equals(type) && CLAIM.matcher(path).matches())) {
                throw new IOException("所选条目与文件清单不一致：" + path);
            }
        }

        String metadata = new JSONObject()
                .put("id", staged.getName())
                .put("name", name)
                .put("importedAt", System.currentTimeMillis())
                .put("paths", paths)
                .toString();
        Files.write(new File(staged, "index.json").toPath(), metadata.getBytes(StandardCharsets.UTF_8));
        return new Snapshot(staged, metadata, Map.copyOf(files));
    }

    private void writePointer(String id) throws IOException {
        FileOutputStream stream = pointer.startWrite();
        try {
            stream.write(id.getBytes(StandardCharsets.UTF_8));
            pointer.finishWrite(stream);
        } catch (IOException error) {
            pointer.failWrite(stream);
            throw error;
        }
        String publishedId = new String(pointer.readFully(), StandardCharsets.UTF_8);
        if (!id.equals(publishedId)) throw new IOException("无法保存当前快照");
    }

    private static Snapshot restore(File directory, String metadata) throws IOException, JSONException {
        JSONObject index = new JSONObject(metadata);
        if (!directory.getName().equals(index.getString("id"))) throw new IOException("本地快照索引不匹配");
        JSONArray paths = index.getJSONArray("paths");
        Map<String, File> files = new LinkedHashMap<>();
        for (int i = 0; i < paths.length(); i++) {
            String path = paths.getString(i);
            File file = new File(directory, i + ".item");
            if (!safePath(path) || !supportedPath(path) || !file.isFile() || files.put(path, file) != null) {
                throw new IOException("本地快照文件缺失或索引损坏");
            }
        }
        return new Snapshot(directory, metadata, Map.copyOf(files));
    }

    private static boolean safePath(String path) {
        if (path.isEmpty() || path.length() > 1024 || UNSAFE_PATH.matcher(path).find()
                || path.endsWith(".") || path.endsWith(" ")) return false;
        for (String part : path.split("/", -1)) {
            if (part.isEmpty() || part.equals(".") || part.equals("..") || RESERVED.matcher(part).matches()) return false;
        }
        return true;
    }

    private static boolean supportedPath(String path) {
        if (path.startsWith("library/")) return LIBRARY.matcher(path).matches();
        if (path.startsWith("claims/")) return CLAIM.matcher(path).matches();
        if (path.startsWith("nightshift/")) return path.toLowerCase(Locale.ROOT).endsWith(".md");
        if (!path.startsWith("experiments/")) return false;
        String[] parts = path.split("/");
        if (parts.length < 3) return false;
        boolean resultsFolder = false;
        for (int i = 1; i < parts.length; i++) {
            String part = parts[i];
            if (part.startsWith(".") || part.endsWith(".") || part.endsWith(" ")) return false;
            if (i < parts.length - 1 && PRIVATE_DIR.matcher(part).matches()) return false;
            if (i > 1 && i < parts.length - 1 && part.equalsIgnoreCase("results")) resultsFolder = true;
        }
        String file = parts[parts.length - 1];
        return FIGURE.matcher(path).matches() || REPORT.matcher(file).matches()
                || resultsFolder && RESULT.matcher(file).find();
    }

    private static MessageDigest sha256() {
        try {
            return MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException error) {
            throw new IllegalStateException(error);
        }
    }

    private static long copyBounded(InputStream input, OutputStream output, long limit,
                                    MessageDigest digest, CRC32 crc, String limitMessage) throws IOException {
        byte[] buffer = new byte[64 * 1024];
        long total = 0;
        for (int count; (count = input.read(buffer)) != -1;) {
            total += count;
            if (total > limit) throw new IOException(limitMessage);
            if (digest != null) digest.update(buffer, 0, count);
            if (crc != null) crc.update(buffer, 0, count);
            output.write(buffer, 0, count);
        }
        return total;
    }

    private static void cleanup(File directory, File preserved) {
        File[] children = directory.listFiles();
        if (children == null) return;
        for (File child : children) {
            if (directory.equals(preserved) || child.equals(preserved)) continue;
            if (preserved != null || directory.getName().equals("snapshots")) {
                // The store root also contains the AtomicFile and its recovery file.
                if (!child.isDirectory() || !SNAPSHOT_ID.matcher(child.getName()).matches()) continue;
            }
            if (child.isDirectory()) { cleanup(child, null); }
            else if (!child.delete()) Log.w("KnowledgeAnchor", "Cannot remove stale snapshot file");
        }
        if (preserved == null && SNAPSHOT_ID.matcher(directory.getName()).matches()) directory.delete();
    }
}
