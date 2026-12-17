package com.qingyue.reader;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import androidx.core.content.FileProvider;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Locale;
import java.util.concurrent.TimeUnit;

import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;

/**
 * 更新桥接：查 GitHub Releases 最新版；App 内自动下载 APK 并拉起系统安装界面。
 *
 * 设计要点：
 *  1) 检查更新与下载安装分开两个 OkHttpClient：检查 10 秒超时、失败静默；
 *     下载给足时间（read 30 秒、无总超时），支持 GitHub 302 跳到 CDN。
 *  2) 下载前校验安装包：必须是 https 的 GitHub 域名、包名一致、versionCode 高于当前版本，
 *     避免误装其它应用或旧包。安装权限仍由系统弹窗确认，不静默安装。
 *  3) 首次自动更新需用户允许「安装未知应用」（Android 8+）：未授权时跳到对应设置页，
 *     返回后（onResume）若有授权则自动继续下载。
 *  4) 回调网页：window.__updateProgress(pct) / __updateNeedPermission() /
 *     __updateDownloaded() / __updateFail(msg)，与 checkUpdate 的 __updateResult 并列。
 */
public class UpdateBridge {

    private static final String TAG = "UpdateBridge";
    private static final String API_LATEST =
            "https://api.github.com/repos/yellowcat-ai/qingyue-reader/releases/latest";
    private static final String PAGE_RELEASES =
            "https://github.com/yellowcat-ai/qingyue-reader/releases";
    private static final String APK_NAME = "qingyue-update.apk";

    private final Context ctx;
    private final WebView webView;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final OkHttpClient http = new OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(10, TimeUnit.SECONDS)
            .callTimeout(12, TimeUnit.SECONDS)
            .build();
    private final OkHttpClient dlHttp = new OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .callTimeout(0, TimeUnit.SECONDS)
            .build();

    private volatile boolean downloading = false;
    private volatile int lastPct = 0;
    private volatile boolean pendingInstall = false;
    private volatile String pendingUrl = null;
    private volatile long pendingSize = 0L;

    public UpdateBridge(Context ctx, WebView webView) {
        this.ctx = ctx;
        this.webView = webView;
    }

    /** 本地版本，形如 1.57.0 */
    @JavascriptInterface
    public String getLocalVersion() {
        try {
            PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            return pi.versionName == null ? "" : pi.versionName;
        } catch (Throwable t) {
            return "";
        }
    }

    /**
     * 异步检查更新。结果通过 window.__updateResult(json) 回调：
     * { ok, hasUpdate, local, remote, name, page, apk, apkSize }
     * 失败时 ok=false，网页侧自行决定是否提示（启动静默检查不提示）。
     */
    @JavascriptInterface
    public void checkUpdate() {
        try {
            Request req = new Request.Builder()
                    .url(API_LATEST)
                    .header("Accept", "application/vnd.github+json")
                    .header("User-Agent", "qingyue-reader-update")
                    .build();
            http.newCall(req).enqueue(new Callback() {
                @Override public void onFailure(Call call, IOException e) {
                    Log.w(TAG, "checkUpdate: " + e);
                    emitFail();
                }
                @Override public void onResponse(Call call, Response r) {
                    try {
                        if (!r.isSuccessful() || r.body() == null) { emitFail(); return; }
                        JSONObject o = new JSONObject(r.body().string());
                        String tag = o.optString("tag_name", "");        // app-v1.57
                        String remote = versionOf(tag);
                        String local = getLocalVersion();
                        boolean hasUpdate = compare(remote, local) > 0;

                        // 从 assets 里找 apk 直链（发布页作兜底）
                        String apk = "";
                        long apkSize = 0;
                        JSONArray assets = o.optJSONArray("assets");
                        if (assets != null) {
                            for (int i = 0; i < assets.length(); i++) {
                                JSONObject a = assets.optJSONObject(i);
                                if (a != null && a.optString("name", "").endsWith(".apk")) {
                                    apk = a.optString("browser_download_url", "");
                                    apkSize = a.optLong("size", 0);
                                    break;
                                }
                            }
                        }

                        JSONObject res = new JSONObject();
                        res.put("ok", true);
                        res.put("hasUpdate", hasUpdate);
                        res.put("local", local);
                        res.put("remote", remote);
                        res.put("name", o.optString("name", ""));
                        res.put("page", o.optString("html_url", PAGE_RELEASES));
                        res.put("apk", apk);
                        res.put("apkSize", apkSize);
                        emit("__updateResult", res.toString());
                    } catch (Throwable t) {
                        Log.w(TAG, "parse update: " + t);
                        emitFail();
                    }
                }
            });
        } catch (Throwable t) {
            Log.w(TAG, "checkUpdate start: " + t);
            emitFail();
        }
    }

    /**
     * App 内自动更新：下载最新版 APK 并拉起系统安装界面。
     * 未授权「安装未知应用」时先跳设置页，用户返回后由 onResume() 自动继续。
     */
    @JavascriptInterface
    public void downloadAndInstall(String url, double size) {
        if (!isAllowedUrl(url)) {
            emit("__updateFail", jsonStr("下载地址不受信任"));
            return;
        }
        if (downloading) {
            emit("__updateProgress", String.valueOf(lastPct));
            return;
        }
        long expect = size > 0 ? (long) size : 0L;
        if (!canInstall()) {
            pendingInstall = true;
            pendingUrl = url;
            pendingSize = expect;
            emit("__updateNeedPermission", "true");
            openInstallPermission();
            return;
        }
        startDownload(url, expect);
    }

    /** MainActivity.onResume() 调用：从「安装未知应用」设置页返回后，有权限就继续下载 */
    public void onResume() {
        if (!pendingInstall) return;
        pendingInstall = false;
        String url = pendingUrl;
        long size = pendingSize;
        pendingUrl = null;
        pendingSize = 0L;
        if (url == null) return;
        if (canInstall()) {
            if (!downloading) {
                emit("__updateProgress", "0");
                startDownload(url, size);
            }
        } else {
            emit("__updateFail", jsonStr("未允许安装未知应用"));
        }
    }

    /** 用系统浏览器打开发布页：自动更新不可用时的兜底 */
    @JavascriptInterface
    public void openReleasePage(String url) {
        final String target = (url == null || !url.startsWith("https://")) ? PAGE_RELEASES : url;
        main.post(() -> {
            try {
                Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(target));
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(i);
            } catch (Throwable t) {
                Log.w(TAG, "openReleasePage: " + t);
            }
        });
    }

    /* ================= 下载与安装 ================= */

    private void startDownload(final String url, final long expectSize) {
        synchronized (this) {
            if (downloading) {
                emit("__updateProgress", String.valueOf(lastPct));
                return;
            }
            downloading = true;
        }
        lastPct = 0;
        Request req = new Request.Builder()
                .url(url)
                .header("User-Agent", "qingyue-reader-update")
                .build();
        dlHttp.newCall(req).enqueue(new Callback() {
            @Override public void onFailure(Call call, IOException e) {
                downloading = false;
                Log.w(TAG, "download: " + e);
                emit("__updateFail", jsonStr("网络错误，下载失败"));
            }

            @Override public void onResponse(Call call, Response r) {
                try {
                    if (!r.isSuccessful() || r.body() == null) {
                        downloading = false;
                        emit("__updateFail", jsonStr("下载失败（HTTP " + r.code() + "）"));
                        return;
                    }
                    long total = r.body().contentLength();
                    if (total <= 0) total = expectSize;
                    File dir = downloadDir();
                    if (dir == null) {
                        downloading = false;
                        emit("__updateFail", jsonStr("存储空间不可用"));
                        return;
                    }
                    if (!dir.exists() && !dir.mkdirs()) {
                        downloading = false;
                        emit("__updateFail", jsonStr("无法创建下载目录"));
                        return;
                    }
                    File part = new File(dir, APK_NAME + ".part");
                    File apk = new File(dir, APK_NAME);
                    if (apk.exists()) apk.delete();
                    long got = 0;
                    long lastEmitAt = 0;
                    int lastEmitted = -1;
                    InputStream in = r.body().byteStream();
                    FileOutputStream out = new FileOutputStream(part, false);
                    try {
                        byte[] buf = new byte[16384];
                        int n;
                        while ((n = in.read(buf)) != -1) {
                            out.write(buf, 0, n);
                            got += n;
                            long now = System.currentTimeMillis();
                            if (now - lastEmitAt >= 150) {
                                lastEmitAt = now;
                                int pct = total > 0 ? (int) Math.min(99, got * 100 / total) : -1;
                                if (pct != lastEmitted) {
                                    lastEmitted = pct;
                                    lastPct = pct;
                                    emit("__updateProgress", String.valueOf(pct));
                                }
                            }
                        }
                        out.flush();
                    } finally {
                        try { out.close(); } catch (Throwable ignore) { }
                        try { in.close(); } catch (Throwable ignore) { }
                    }
                    if (expectSize > 0 && got != expectSize) {
                        part.delete();
                        downloading = false;
                        emit("__updateFail", jsonStr("下载不完整，请重试"));
                        return;
                    }
                    if (!part.renameTo(apk)) {
                        part.delete();
                        downloading = false;
                        emit("__updateFail", jsonStr("保存安装包失败"));
                        return;
                    }
                    String err = verifyApk(apk);
                    if (err != null) {
                        apk.delete();
                        downloading = false;
                        emit("__updateFail", jsonStr(err));
                        return;
                    }
                    downloading = false;
                    lastPct = 100;
                    emit("__updateProgress", "100");
                    installApk(apk);
                } catch (Throwable t) {
                    downloading = false;
                    Log.w(TAG, "download: " + t);
                    emit("__updateFail", jsonStr("下载失败：" + msgOf(t)));
                } finally {
                    try { r.close(); } catch (Throwable ignore) { }
                }
            }
        });
    }

    /** 校验下载到的包：能解析、包名一致、versionCode 高于当前版本；通过返回 null */
    private String verifyApk(File apk) {
        try {
            PackageManager pm = ctx.getPackageManager();
            PackageInfo info = pm.getPackageArchiveInfo(apk.getAbsolutePath(), 0);
            if (info == null) return "安装包解析失败";
            if (!ctx.getPackageName().equals(info.packageName)) return "安装包不是本应用";
            PackageInfo self = pm.getPackageInfo(ctx.getPackageName(), 0);
            long next = Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
            long cur = Build.VERSION.SDK_INT >= 28 ? self.getLongVersionCode() : self.versionCode;
            if (next <= cur) return "安装包版本不高于当前版本";
            return null;
        } catch (Throwable t) {
            Log.w(TAG, "verifyApk: " + t);
            return "校验安装包失败";
        }
    }

    private void installApk(File apk) {
        main.post(() -> {
            try {
                Uri uri = FileProvider.getUriForFile(ctx, ctx.getPackageName() + ".fileprovider", apk);
                Intent i = new Intent(Intent.ACTION_VIEW);
                i.setDataAndType(uri, "application/vnd.android.package-archive");
                i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(i);
                emit("__updateDownloaded", "true");
            } catch (Throwable t) {
                Log.w(TAG, "installApk: " + t);
                emit("__updateFail", jsonStr("无法启动安装界面，请到 GitHub Releases 手动下载"));
            }
        });
    }

    /** 是否已允许本应用安装未知应用（Android 8+ 必须） */
    private boolean canInstall() {
        try {
            return Build.VERSION.SDK_INT < 26 || ctx.getPackageManager().canRequestPackageInstalls();
        } catch (Throwable t) {
            return true;
        }
    }

    private void openInstallPermission() {
        main.post(() -> {
            try {
                Intent i = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + ctx.getPackageName()));
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(i);
            } catch (Throwable t) {
                Log.w(TAG, "openInstallPermission: " + t);
                pendingInstall = false;
                emit("__updateFail", jsonStr("无法打开「安装未知应用」设置页"));
            }
        });
    }

    private File downloadDir() {
        try {
            File ext = ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
            if (ext != null) return ext;
        } catch (Throwable ignore) { }
        try {
            return new File(ctx.getFilesDir(), "update");
        } catch (Throwable t) {
            return null;
        }
    }

    private static boolean isAllowedUrl(String url) {
        if (url == null) return false;
        try {
            Uri u = Uri.parse(url);
            if (!"https".equals(u.getScheme())) return false;
            String h = u.getHost();
            if (h == null) return false;
            h = h.toLowerCase(Locale.ROOT);
            return h.equals("github.com") || h.endsWith(".github.com")
                    || h.equals("githubusercontent.com") || h.endsWith(".githubusercontent.com");
        } catch (Throwable t) {
            return false;
        }
    }

    private static String msgOf(Throwable t) {
        String m = t.getMessage();
        return (m == null || m.isEmpty()) ? t.getClass().getSimpleName() : m;
    }

    private void emitFail() {
        try {
            JSONObject o = new JSONObject();
            o.put("ok", false);
            emit("__updateResult", o.toString());
        } catch (Throwable ignore) { }
    }

    private void emit(final String fn, final String rawArg) {
        main.post(() -> {
            try {
                webView.evaluateJavascript(
                        "window." + fn + "&&window." + fn + "(" + rawArg + ")", null);
            } catch (Throwable t) {
                Log.w(TAG, "emit " + fn + ": " + t);
            }
        });
    }

    private static String jsonStr(String s) {
        try {
            return JSONObject.quote(s == null ? "" : s);
        } catch (Throwable t) {
            return "\"\"";
        }
    }

    /** app-v1.57 → 1.57 */
    private static String versionOf(String tag) {
        if (tag == null) return "";
        int i = tag.indexOf('v');
        return i >= 0 ? tag.substring(i + 1).trim() : tag.trim();
    }

    /** 逐段比较版本号，a>b 返回正数，相等返回 0 */
    private static int compare(String a, String b) {
        int[] x = parts(a), y = parts(b);
        for (int i = 0; i < 3; i++) {
            if (x[i] != y[i]) return x[i] - y[i];
        }
        return 0;
    }

    private static int[] parts(String v) {
        int[] out = new int[3];
        if (v == null) return out;
        String[] seg = v.split("\\.");
        for (int i = 0; i < 3 && i < seg.length; i++) {
            try { out[i] = Integer.parseInt(seg[i].trim()); } catch (Throwable ignore) { }
        }
        return out;
    }
}
