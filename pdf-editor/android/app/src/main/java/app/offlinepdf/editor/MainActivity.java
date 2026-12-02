package app.offlinepdf.editor;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.content.res.AssetManager;
import android.database.Cursor;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.ParcelFileDescriptor;
import android.print.PageRange;
import android.print.PrintAttributes;
import android.print.PrintDocumentAdapter;
import android.print.PrintDocumentInfo;
import android.print.PrintManager;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.window.OnBackInvokedDispatcher;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * 오프라인 PDF 편집기 셸.
 * - INTERNET 권한 없음: OS 차원에서 네트워크 불가.
 * - 웹 앱(assets/www/index.html, CSP 내장)을 가상 출처 https://appassets.androidplatform.net 로 제공.
 * - 그 외 모든 요청·페이지 이동 차단. 파일 접근은 사용자가 고른 파일(SAF)로만.
 * - 화면 캡처·최근 앱 미리보기 차단(FLAG_SECURE).
 */
public class MainActivity extends Activity {
    private static final String HOST = "appassets.androidplatform.net";
    private static final String ORIGIN = "https://" + HOST;
    private static final String INDEX = ORIGIN + "/index.html";
    private static final int REQ_OPEN = 1, REQ_SAVE = 2;
    private static final int CHUNK = 768 * 1024;

    private WebView web;
    private ValueCallback<Uri[]> fileCallback;
    private boolean fallbackTried;

    // 저장/인쇄용 임시 파일 (앱 전용 캐시, 처리 후 삭제)
    private final Map<Integer, File> outFiles = Collections.synchronizedMap(new HashMap<>());
    private final Map<Integer, String> outMime = Collections.synchronizedMap(new HashMap<>());
    private final AtomicInteger seq = new AtomicInteger(1);
    private int pendingSaveId = -1;

    // 다른 앱에서 받은 PDF
    private volatile byte[] pendingBytes;
    private volatile String pendingName;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE);
        clearTemp();

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#12151C"));
        setContentView(web);
        // 상태바/내비게이션바/키보드 영역만큼 여백 (edge-to-edge 대응)
        web.setOnApplyWindowInsetsListener((v, insets) -> {
            int l, t, r, b;
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets i = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime() | WindowInsets.Type.displayCutout());
                l = i.left; t = i.top; r = i.right; b = i.bottom;
            } else {
                l = insets.getSystemWindowInsetLeft(); t = insets.getSystemWindowInsetTop();
                r = insets.getSystemWindowInsetRight(); b = insets.getSystemWindowInsetBottom();
            }
            v.setPadding(l, t, r, b);
            return insets;
        });

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);          // 사용자가 고른 파일(content://)을 파일 입력으로 읽기 위해 필요. 페이지 CSP가 직접 로드는 차단.
        s.setGeolocationEnabled(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setSupportMultipleWindows(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setSafeBrowsingEnabled(false);        // 외부 조회 기능 끔 (어차피 네트워크 없음)
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setTextZoom(100);
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG);

        web.setWebViewClient(new Client());
        web.setWebChromeClient(new Chrome());
        web.addJavascriptInterface(new Bridge(), "AndroidBridge");

        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::handleBack);
        }
        handleIntent(getIntent());
        web.loadUrl(INDEX);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleIntent(intent);
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {   // API 32 이하
        handleBack();
    }

    private void handleBack() {
        web.evaluateJavascript("(window.__nativeBack&&window.__nativeBack())?'1':'0'", v -> {
            if (!"\"1\"".equals(v)) finish();
        });
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            web.removeJavascriptInterface("AndroidBridge");
            web.destroy();
        }
        clearTemp();
        super.onDestroy();
    }

    private File tempDir() {
        File d = new File(getCacheDir(), "out");
        //noinspection ResultOfMethodCallIgnored
        d.mkdirs();
        return d;
    }

    private void clearTemp() {
        File[] fs = tempDir().listFiles();
        if (fs != null) for (File f : fs) //noinspection ResultOfMethodCallIgnored
            f.delete();
    }

    private static String safeName(String n) {
        if (n == null) n = "document";
        n = n.replaceAll("[\\u0000-\\u001f\\u007f/\\\\:*?\"<>|]+", "_").trim();
        if (n.isEmpty() || n.startsWith(".")) n = "document" + n;
        return n.length() > 180 ? n.substring(0, 180) : n;
    }

    private void js(String code) {
        runOnUiThread(() -> web.evaluateJavascript(code, null));
    }

    // ───────── 외부 앱에서 받은 PDF ─────────
    private void handleIntent(Intent intent) {
        if (intent == null) return;
        Uri uri = null;
        if (Intent.ACTION_VIEW.equals(intent.getAction())) uri = intent.getData();
        else if (Intent.ACTION_SEND.equals(intent.getAction())) {
            uri = Build.VERSION.SDK_INT >= 33 ? intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class) : legacyStream(intent);
        }
        if (uri == null || !"content".equals(uri.getScheme())) return;
        final Uri u = uri;
        new Thread(() -> {
            try (InputStream in = getContentResolver().openInputStream(u)) {
                if (in == null) return;
                ByteArrayOutputStream bo = new ByteArrayOutputStream();
                byte[] buf = new byte[65536];
                int n;
                long total = 0;
                while ((n = in.read(buf)) > 0) {
                    total += n;
                    if (total > 500L * 1024 * 1024) throw new IOException("too large");
                    bo.write(buf, 0, n);
                }
                pendingName = displayName(u);
                pendingBytes = bo.toByteArray();
                js("window.__nativeOpen&&window.__nativeOpen()");
            } catch (Exception e) {
                js("alert('파일을 열 수 없습니다')");
            }
        }).start();
    }

    @SuppressWarnings("deprecation")
    private static Uri legacyStream(Intent i) {
        return i.getParcelableExtra(Intent.EXTRA_STREAM);
    }

    private String displayName(Uri u) {
        try (Cursor c = getContentResolver().query(u, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                String n = c.getString(0);
                if (n != null) return safeName(n);
            }
        } catch (Exception ignored) { }
        return "document.pdf";
    }

    // ───────── 파일 선택(열기) / 저장 결과 ─────────
    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        super.onActivityResult(req, res, data);
        if (req == REQ_OPEN) {
            Uri[] result = null;
            if (res == RESULT_OK && data != null) {
                List<Uri> list = new ArrayList<>();
                ClipData clip = data.getClipData();
                if (clip != null) for (int i = 0; i < clip.getItemCount(); i++) list.add(clip.getItemAt(i).getUri());
                else if (data.getData() != null) list.add(data.getData());
                result = list.toArray(new Uri[0]);
            }
            if (fileCallback != null) fileCallback.onReceiveValue(result);
            fileCallback = null;
        } else if (req == REQ_SAVE) {
            int id = pendingSaveId;
            pendingSaveId = -1;
            File f = outFiles.remove(id);
            outMime.remove(id);
            boolean ok = false;
            if (res == RESULT_OK && data != null && data.getData() != null && f != null) {
                try (InputStream in = new FileInputStream(f); OutputStream out = getContentResolver().openOutputStream(data.getData(), "wt")) {
                    if (out != null) {
                        copy(in, out);
                        ok = true;
                    }
                } catch (IOException ignored) { }
            }
            if (f != null) //noinspection ResultOfMethodCallIgnored
                f.delete();
            js("window.__nativeDone&&window.__nativeDone(" + id + "," + ok + ",null)");
        }
    }

    private static void copy(InputStream in, OutputStream out) throws IOException {
        byte[] buf = new byte[65536];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        out.flush();
    }

    private class Chrome extends WebChromeClient {
        @Override
        public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
            if (fileCallback != null) fileCallback.onReceiveValue(null);
            fileCallback = cb;
            List<String> mimes = new ArrayList<>();
            for (String a : p.getAcceptTypes()) {
                if (a == null) continue;
                for (String t : a.split(",")) {
                    t = t.trim();
                    if (t.contains("/")) mimes.add(t);
                }
            }
            Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            i.addCategory(Intent.CATEGORY_OPENABLE);
            i.setType(mimes.size() == 1 ? mimes.get(0) : "*/*");
            if (mimes.size() > 1) i.putExtra(Intent.EXTRA_MIME_TYPES, mimes.toArray(new String[0]));
            i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, p.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
            try {
                startActivityForResult(i, REQ_OPEN);
            } catch (ActivityNotFoundException e) {
                fileCallback = null;
                return false;
            }
            return true;
        }
    }

    // ───────── 웹 콘텐츠 제공 / 차단 ─────────
    private class Client extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest req) {
            Uri u = req.getUrl();
            if ("https".equals(u.getScheme()) && HOST.equals(u.getHost()) && "/index.html".equals(u.getPath())) {
                try {
                    InputStream in = getAssets().open("www/index.html", AssetManager.ACCESS_STREAMING);
                    Map<String, String> h = new HashMap<>();
                    h.put("Cache-Control", "no-store");
                    h.put("X-Content-Type-Options", "nosniff");
                    h.put("Referrer-Policy", "no-referrer");
                    return new WebResourceResponse("text/html", "utf-8", 200, "OK", h, in);
                } catch (IOException e) {
                    return blocked();
                }
            }
            return blocked();   // 그 외 모든 요청 차단
        }

        private WebResourceResponse blocked() {
            return new WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", new HashMap<>(), new ByteArrayInputStream(new byte[0]));
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
            return true;   // 페이지 이동 금지
        }

        @Override
        public void onReceivedError(WebView v, WebResourceRequest req, WebResourceError err) {
            // 일부 기기에서 가로채기 로드가 실패하면 같은 출처로 직접 로드
            if (req.isForMainFrame() && !fallbackTried) {
                fallbackTried = true;
                try (InputStream in = getAssets().open("www/index.html")) {
                    ByteArrayOutputStream bo = new ByteArrayOutputStream();
                    copy(in, bo);
                    v.loadDataWithBaseURL(INDEX, bo.toString(StandardCharsets.UTF_8.name()), "text/html", "utf-8", null);
                } catch (IOException ignored) { }
            }
        }

        @Override
        public boolean onRenderProcessGone(WebView v, android.webkit.RenderProcessGoneDetail d) {
            recreate();   // 메모리 부족 등으로 렌더러가 종료되면 앱을 다시 시작
            return true;
        }
    }

    // ───────── 인쇄: PDF 파일을 그대로(벡터) 인쇄 서비스에 전달 ─────────
    private static class PdfPrintAdapter extends PrintDocumentAdapter {
        private final File file;
        private final String name;

        PdfPrintAdapter(File f, String n) { file = f; name = n; }

        @Override
        public void onLayout(PrintAttributes o, PrintAttributes n, CancellationSignal c, LayoutResultCallback cb, Bundle extras) {
            if (c.isCanceled()) { cb.onLayoutCancelled(); return; }
            cb.onLayoutFinished(new PrintDocumentInfo.Builder(name).setContentType(PrintDocumentInfo.CONTENT_TYPE_DOCUMENT).build(), true);
        }

        @Override
        public void onWrite(PageRange[] pages, ParcelFileDescriptor dest, CancellationSignal c, WriteResultCallback cb) {
            try (InputStream in = new FileInputStream(file); OutputStream out = new FileOutputStream(dest.getFileDescriptor())) {
                copy(in, out);
                if (c.isCanceled()) cb.onWriteCancelled();
                else cb.onWriteFinished(new PageRange[]{PageRange.ALL_PAGES});
            } catch (IOException e) {
                cb.onWriteFailed(e.getMessage());
            }
        }

        @Override
        public void onFinish() {
            //noinspection ResultOfMethodCallIgnored
            file.delete();
        }
    }

    // ───────── JS 브리지 (이 앱의 내장 페이지만 로드되므로 다른 출처에서 호출될 수 없음) ─────────
    class Bridge {
        @JavascriptInterface
        public String info() {
            return "{\"version\":\"" + BuildConfig.VERSION_NAME + "\",\"code\":" + BuildConfig.VERSION_CODE + "}";
        }

        @JavascriptInterface
        public int begin(String name, String mime) {
            try {
                int id = seq.getAndIncrement();
                File f = File.createTempFile("o" + id + "_", ".bin", tempDir());
                outFiles.put(id, f);
                outMime.put(id, (mime == null || mime.isEmpty()) ? "application/octet-stream" : mime);
                return id;
            } catch (IOException e) {
                return -1;
            }
        }

        @JavascriptInterface
        public boolean append(int id, String b64) {
            File f = outFiles.get(id);
            if (f == null) return false;
            try (FileOutputStream out = new FileOutputStream(f, true)) {
                out.write(Base64.decode(b64, Base64.DEFAULT));
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public void save(int id) {
            // 이름은 JS 에서 정한 값을 그대로 쓰되 경로 문자 제거
            runOnUiThread(() -> {
                File f = outFiles.get(id);
                if (f == null) { js("window.__nativeDone&&window.__nativeDone(" + id + ",false,null)"); return; }
                String nm = safeName(names.getOrDefault(id, "document"));
                Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType(outMime.get(id));
                i.putExtra(Intent.EXTRA_TITLE, nm);
                pendingSaveId = id;
                try {
                    startActivityForResult(i, REQ_SAVE);
                } catch (ActivityNotFoundException e) {
                    pendingSaveId = -1;
                    js("window.__nativeDone&&window.__nativeDone(" + id + ",false,null)");
                }
            });
        }

        private final Map<Integer, String> names = Collections.synchronizedMap(new HashMap<>());

        @JavascriptInterface
        public void setName(int id, String name) {
            names.put(id, name);
        }

        @JavascriptInterface
        public void print(int id, String jobName) {
            runOnUiThread(() -> {
                File f = outFiles.remove(id);
                outMime.remove(id);
                if (f == null) { js("window.__nativeDone&&window.__nativeDone(" + id + ",false,null)"); return; }
                PrintManager pm = (PrintManager) getSystemService(PRINT_SERVICE);
                String nm = safeName(jobName);
                pm.print(nm, new PdfPrintAdapter(f, nm), new PrintAttributes.Builder().build());
                js("window.__nativeDone&&window.__nativeDone(" + id + ",true,null)");
            });
        }

        @JavascriptInterface
        public String pending() {
            byte[] b = pendingBytes;
            if (b == null) return "";
            int chunks = (b.length + CHUNK - 1) / CHUNK;
            String n = pendingName == null ? "document.pdf" : pendingName;
            return "{\"name\":" + jsonStr(n) + ",\"size\":" + b.length + ",\"chunks\":" + chunks + "}";
        }

        @JavascriptInterface
        public String pendingChunk(int i) {
            byte[] b = pendingBytes;
            if (b == null || i < 0) return "";
            int o = i * CHUNK;
            if (o >= b.length) return "";
            return Base64.encodeToString(b, o, Math.min(CHUNK, b.length - o), Base64.NO_WRAP);
        }

        @JavascriptInterface
        public void pendingDone() {
            pendingBytes = null;
            pendingName = null;
        }
    }

    private static String jsonStr(String s) {
        StringBuilder sb = new StringBuilder("\"");
        for (char c : s.toCharArray()) {
            if (c == '"' || c == '\\') sb.append('\\').append(c);
            else if (c < 0x20 || c == 0x2028 || c == 0x2029) sb.append(String.format("\\u%04x", (int) c));
            else sb.append(c);
        }
        return sb.append('"').toString();
    }
}
