package org.knowledgeanchor.mobile;

import android.app.Activity;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.pdf.PdfRenderer;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import android.view.Gravity;
import android.widget.Button;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.io.File;
import java.io.IOException;

public final class PdfActivity extends Activity {
    private PdfRenderer renderer;
    private ImageView image;
    private TextView count;
    private Button previous;
    private Button next;
    private int currentPage;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setBackgroundColor(Color.WHITE);

        Button back = new Button(this);
        back.setText("返回");
        back.setOnClickListener(view -> finish());
        layout.addView(back, new LinearLayout.LayoutParams(-2, -2));
        TextView title = new TextView(this);
        title.setText(getIntent().getStringExtra("title"));
        title.setTextSize(20);
        title.setPadding(16, 8, 16, 12);
        layout.addView(title, new LinearLayout.LayoutParams(-1, -2));

        ScrollView scroll = new ScrollView(this);
        image = new ImageView(this);
        image.setAdjustViewBounds(true);
        scroll.addView(image);
        layout.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
        LinearLayout controls = new LinearLayout(this);
        controls.setGravity(Gravity.CENTER);
        previous = new Button(this);
        previous.setText("上一页");
        previous.setOnClickListener(view -> showPage(currentPage - 1));
        controls.addView(previous);
        count = new TextView(this);
        count.setGravity(Gravity.CENTER);
        controls.addView(count, new LinearLayout.LayoutParams(0, -2, 1));
        next = new Button(this);
        next.setText("下一页");
        next.setOnClickListener(view -> showPage(currentPage + 1));
        controls.addView(next);
        layout.addView(controls, new LinearLayout.LayoutParams(-1, -2));
        setContentView(layout);
        MainActivity.applyInsets(layout, false);

        File file = new File(getIntent().getStringExtra("file"));
        ParcelFileDescriptor descriptor = null;
        try {
            descriptor = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
            renderer = new PdfRenderer(descriptor);
            descriptor = null;
            showPage(state == null ? 0 : state.getInt("page"));
        } catch (IOException | RuntimeException error) {
            if (descriptor != null) {
                try { descriptor.close(); } catch (IOException ignored) { }
            }
            count.setText("无法打开此 PDF");
            previous.setEnabled(false);
            next.setEnabled(false);
        }
    }

    private void showPage(int pageNumber) {
        int pages = renderer.getPageCount();
        if (pageNumber < 0 || pageNumber >= pages) return;
        try (PdfRenderer.Page page = renderer.openPage(pageNumber)) {
            int screenWidth = getResources().getDisplayMetrics().widthPixels;
            double scale = Math.min(Math.min(screenWidth, 1440) / (double) page.getWidth(),
                    2800.0 / page.getHeight());
            int width = Math.max(1, (int) (page.getWidth() * scale));
            int height = Math.max(1, (int) (page.getHeight() * scale));
            Bitmap bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
            bitmap.eraseColor(Color.WHITE);
            page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY);
            image.setImageBitmap(bitmap);
            image.setContentDescription("PDF 第 " + (pageNumber + 1) + " 页");
            currentPage = pageNumber;
            count.setText((pageNumber + 1) + " / " + pages);
            previous.setEnabled(pageNumber > 0);
            next.setEnabled(pageNumber + 1 < pages);
        } catch (RuntimeException error) {
            count.setText("此 PDF 页面无法显示");
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        state.putInt("page", currentPage);
        super.onSaveInstanceState(state);
    }

    @Override
    protected void onDestroy() {
        if (renderer != null) renderer.close();
        super.onDestroy();
    }
}
