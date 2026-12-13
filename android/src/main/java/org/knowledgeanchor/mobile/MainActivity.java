package org.knowledgeanchor.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.res.Configuration;
import android.database.Cursor;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.util.Log;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.window.OnBackInvokedDispatcher;
import android.widget.FrameLayout;
import android.widget.Toast;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    private static final int PICK_PACKAGE = 1;
    private final ExecutorService imports = Executors.newSingleThreadExecutor();
    private SnapshotStore store;
    private WebView web;
    private boolean importing;
    private boolean pageReady;
    private Intent pendingOpen;

    @Override
    public void onCreate(Bundle savedState) {
        super.onCreate(savedState);
        store = SnapshotStore.at(new File(getFilesDir(), "snapshots"));
        LocalContent content = new LocalContent(getAssets(), store);
        web = new WebView(this);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);
        web.getSettings().setAllowContentAccess(false);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setSupportMultipleWindows(false);
        web.getSettings().setJavaScriptCanOpenWindowsAutomatically(false);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                pageReady = true;
                handlePendingOpen();
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return content.response(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (!request.isForMainFrame()) return true;
                Uri uri = request.getUrl();
                if (!LocalContent.isLocal(uri)) return true;
                String path = uri.getPath();
                if ("/".equals(path)) return false;
                if ("/action/pick".equals(path)) pickPackage();
                if ("/action/pdf".equals(path)) openPdf(uri.getQueryParameter("path"));
                if ("/action/link".equals(path)) openExternal(uri.getQueryParameter("url"));
                return true;
            }
        });
        FrameLayout container = new FrameLayout(this);
        boolean dark = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                == Configuration.UI_MODE_NIGHT_YES;
        int background = Color.parseColor(dark ? "#141916" : "#F7F8F5");
        web.setBackgroundColor(background);
        container.setBackgroundColor(background);
        container.addView(web, new FrameLayout.LayoutParams(-1, -1));
        setContentView(container);
        applyInsets(container, dark);
        getOnBackInvokedDispatcher().registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                this::goBack);
        if (savedState == null) pendingOpen = getIntent();
        if (savedState == null || web.restoreState(savedState) == null) web.loadUrl(LocalContent.HOME);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        pendingOpen = intent;
        handlePendingOpen();
    }

    private void handlePendingOpen() {
        if (!pageReady || pendingOpen == null || isDestroyed() || isFinishing()) return;
        Intent intent = pendingOpen;
        pendingOpen = null;
        Uri uri;
        if (Intent.ACTION_VIEW.equals(intent.getAction())) {
            uri = intent.getData();
        } else if (Intent.ACTION_SEND.equals(intent.getAction())) {
            uri = intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class);
            if (uri == null && intent.getClipData() != null && intent.getClipData().getItemCount() == 1) {
                uri = intent.getClipData().getItemAt(0).getUri();
            }
        } else return;
        if (importing) {
            Toast.makeText(this, "正在处理知识包，请稍后再打开", Toast.LENGTH_SHORT).show();
            return;
        }
        if (uri == null || !"content".equals(uri.getScheme()) || uri.getAuthority() == null) {
            Toast.makeText(this, "无法读取文件，请保存后从应用内导入", Toast.LENGTH_LONG).show();
            return;
        }
        confirmImport(uri);
    }

    private void confirmImport(Uri uri) {
        importing = true;
        imports.execute(() -> {
            String label = displayName(uri);
            runOnUiThread(() -> {
                if (isDestroyed() || isFinishing()) return;
                if (label == null || !label.toLowerCase(Locale.ROOT).endsWith(".ka")) {
                    importing = false;
                    Toast.makeText(this, "仅支持 .ka 知识包，请检查文件名或保存后从应用内导入", Toast.LENGTH_LONG).show();
                    return;
                }
                String name = label.replaceAll("[\\p{Cntrl}\\p{Cf}]", "");
                if (name.length() > 100) name = name.substring(0, 96) + "… .ka";
                new AlertDialog.Builder(this)
                        .setTitle("导入知识包？")
                        .setMessage(name + "\n\n校验成功后将替换手机上的当前知识库。请只导入可信来源的文件。")
                        .setNegativeButton("取消", (dialog, which) -> importing = false)
                        .setOnCancelListener(dialog -> importing = false)
                        .setPositiveButton("导入", (dialog, which) -> importPackage(uri, label))
                        .show();
            });
        });
    }

    private void goBack() {
        web.evaluateJavascript("(() => { const dialog = document.querySelector('dialog[open]');"
                + " if (!dialog) return false; dialog.close(); return true; })()", handled -> {
            if ("true".equals(handled)) return;
            if (web.canGoBack()) web.goBack();
            else finish();
        });
    }

    static void applyInsets(View view, boolean dark) {
        view.setOnApplyWindowInsetsListener((target, insets) -> {
            Insets edges = insets.getInsets(WindowInsets.Type.systemBars()
                    | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
            target.setPadding(edges.left, edges.top, edges.right, edges.bottom);
            return WindowInsets.CONSUMED;
        });
        WindowInsetsController controller = view.getWindowInsetsController();
        if (controller != null) {
            int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                    | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            controller.setSystemBarsAppearance(dark ? 0 : mask, mask);
        }
        view.requestApplyInsets();
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        web.saveState(outState);
        super.onSaveInstanceState(outState);
    }

    private void pickPackage() {
        if (importing) return;
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        try {
            startActivityForResult(intent, PICK_PACKAGE);
        } catch (ActivityNotFoundException error) {
            Toast.makeText(this, "系统文件选择器不可用", Toast.LENGTH_SHORT).show();
        }
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != PICK_PACKAGE || result != RESULT_OK || data == null || data.getData() == null || importing) return;
        importPackage(data.getData(), null);
    }

    private void importPackage(Uri uri, String confirmedName) {
        importing = true;
        callPage("window.packageImportStarted()");
        imports.execute(() -> {
            String errorMessage = null;
            try {
                String name = confirmedName != null ? confirmedName : displayName(uri);
                store.importPackage(() -> getContentResolver().openInputStream(uri),
                        name == null ? "KnowledgeAnchor.ka" : name);
            } catch (JSONException error) {
                errorMessage = "分享包清单无法读取";
            } catch (IOException | RuntimeException error) {
                String message = error.getMessage();
                errorMessage = message != null && message.chars().anyMatch(c -> c >= 0x3400 && c <= 0x9fff)
                        ? message : "无法导入。请检查文件格式和可用空间。";
                Log.w("KnowledgeAnchor", "Package import failed", error);
            }
            String finished = "window.packageImportFinished("
                    + (errorMessage == null ? "null" : JSONObject.quote(errorMessage)) + ")";
            runOnUiThread(() -> {
                importing = false;
                callPage(finished);
            });
        });
    }

    private String displayName(Uri uri) {
        try (Cursor cursor = getContentResolver().query(uri, new String[] {OpenableColumns.DISPLAY_NAME},
                null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                String name = cursor.getString(0);
                if (name != null && !name.isBlank()) return name;
            }
        } catch (RuntimeException error) {
            Log.w("KnowledgeAnchor", "Cannot query package name", error);
        }
        return uri.getLastPathSegment();
    }

    private void callPage(String script) {
        if (!isFinishing() && !isDestroyed()) web.evaluateJavascript(script, null);
    }

    private void openPdf(String path) {
        SnapshotStore.Snapshot snapshot = store.current();
        if (snapshot == null || path == null || !path.toLowerCase(Locale.ROOT).endsWith(".pdf")) return;
        File file = snapshot.files().get(path);
        if (file == null) {
            Toast.makeText(this, "PDF 未随包", Toast.LENGTH_SHORT).show();
            return;
        }
        Intent intent = new Intent(this, PdfActivity.class);
        intent.putExtra("file", file.getAbsolutePath());
        intent.putExtra("title", path.substring(path.lastIndexOf('/') + 1));
        startActivity(intent);
    }

    private void openExternal(String address) {
        if (address == null) return;
        Uri uri = Uri.parse(address);
        if (!"http".equalsIgnoreCase(uri.getScheme()) && !"https".equalsIgnoreCase(uri.getScheme())) return;
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (ActivityNotFoundException error) {
            Toast.makeText(this, "系统浏览器不可用", Toast.LENGTH_SHORT).show();
        }
    }

    @Override
    protected void onDestroy() {
        imports.shutdown();
        web.destroy();
        super.onDestroy();
    }
}
