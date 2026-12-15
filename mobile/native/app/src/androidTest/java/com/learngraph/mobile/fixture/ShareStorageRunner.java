package com.learngraph.mobile.fixture;

import android.app.Instrumentation;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;
import android.util.Base64;
import com.learngraph.mobile.data.ShareInbox;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/** Exercises only synthetic files; never changes saved servers, accounts, or biometric preferences. */
public class ShareStorageRunner extends Instrumentation {
    @Override public void onCreate(Bundle arguments) { super.onCreate(arguments); start(); }

    private void fixtureAction(String mode) {
        Intent intent = new Intent().setClassName("com.learngraph.mobile.test", ShareFixtureActivity.class.getName());
        intent.putExtra("mode", mode).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(intent);
    }

    private static void require(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }

    @Override public void onStart() {
        Bundle result = new Bundle();
        Context context = getTargetContext();
        List<String> added = new ArrayList<>();
        Set<String> originals = new HashSet<>();
        boolean passed = false;
        for (ShareInbox.Item item : ShareInbox.INSTANCE.list(context)) originals.add(item.getId());
        try {
            require(originals.size() < 45, "Inbox is nearly full; refusing to evict existing shares for a test");
            fixtureAction("grant-only");
            Bundle status = new Bundle();
            status.putString("stream", "WAITING_FOR_URI_GRANT\n");
            sendStatus(1, status);
            Uri alpha = Uri.parse("content://com.learngraph.mobile.test.share-fixture/alpha.txt");
            long deadline = SystemClock.elapsedRealtime() + 30000;
            while (context.checkUriPermission(alpha, android.os.Process.myPid(), android.os.Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    != android.content.pm.PackageManager.PERMISSION_GRANTED && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(50);
            require(context.checkUriPermission(alpha, android.os.Process.myPid(), android.os.Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION)
                == android.content.pm.PackageManager.PERMISSION_GRANTED, "Sender did not grant its private content URI");

            ShareInbox.Item first = ShareInbox.INSTANCE.addFile(context, alpha, "share-fixture", "text/plain");
            require(first != null, "Cross-application URI was not readable");
            added.add(first.getId());
            require(new File(first.getImagePath()).isFile(), "A shared file was deleted immediately after registration");
            require("alpha.txt".equals(first.getName()), "Original display name was not retained");
            String data = ShareInbox.INSTANCE.fileDataUrl(context, first.getId());
            require(data != null, "Shared file cannot be read through the JavaScript bridge");
            String decoded = new String(Base64.decode(data.substring(data.indexOf(',') + 1), Base64.DEFAULT), StandardCharsets.UTF_8);
            require("LearnGraph share fixture alpha.txt".equals(decoded), "Shared file content changed");

            ShareInbox.Item second = ShareInbox.INSTANCE.addFile(context,
                Uri.parse("content://com.learngraph.mobile.test.share-fixture/beta.txt"), "share-fixture", "text/plain");
            require(second != null, "Second file was not saved");
            added.add(second.getId());
            ShareInbox.Item text = ShareInbox.INSTANCE.addText(context, "LearnGraph fixture text", "share-fixture");
            added.add(text.getId());
            require(new File(first.getImagePath()).isFile() && new File(second.getImagePath()).isFile(),
                "Saving another file or text deleted an existing shared file");

            ShareInbox.INSTANCE.remove(context, first.getId());
            require(!new File(first.getImagePath()).exists() && new File(second.getImagePath()).isFile(),
                "Acknowledging one item deleted an unrelated file");
            ShareInbox.Item oversized = ShareInbox.INSTANCE.addFile(context,
                Uri.parse("content://com.learngraph.mobile.test.share-fixture/oversize.bin"), "share-fixture", "application/octet-stream");
            require(oversized == null, "Files over 15 MiB must be rejected");
            require(new File(second.getImagePath()).isFile(), "Oversized rejection deleted a pending share");
            Set<String> remaining = new HashSet<>();
            for (ShareInbox.Item item : ShareInbox.INSTANCE.list(context)) remaining.add(item.getId());
            require(remaining.containsAll(originals), "An existing inbox item was removed by the test");
            result.putString("stream", "PASS: private cross-app URI grant; retained file and exact bytes; multi-item retention; per-item cleanup; oversized rejection\n");
            result.putInt("passed", 5);
            passed = true;
        } catch (Throwable error) {
            result.putString("stream", "FAIL: " + error.getClass().getSimpleName() + ": " + error.getMessage() + "\n");
        } finally {
            for (String id : added) ShareInbox.INSTANCE.remove(context, id);
            fixtureAction("revoke");
        }
        finish(passed ? android.app.Activity.RESULT_OK : android.app.Activity.RESULT_CANCELED, result);
    }
}
