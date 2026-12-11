package com.learngraph.mobile.fixture;

import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.text.SpannableString;
import java.util.ArrayList;

/** A separate-UID sender exercises real, temporary content URI grants on a device. */
public class ShareFixtureActivity extends Activity {
    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        String mode = getIntent().getStringExtra("mode");
        if ("grant-only".equals(mode) || "revoke".equals(mode)) {
            for (String name : new String[] { "alpha.txt", "beta.txt", "oversize.bin" }) {
                Uri uri = Uri.parse("content://com.learngraph.mobile.test.share-fixture/" + name);
                if ("grant-only".equals(mode)) grantUriPermission("com.learngraph.mobile", uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                else revokeUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
            }
            finish();
            return;
        }
        Intent share = new Intent("multiple".equals(mode) ? Intent.ACTION_SEND_MULTIPLE : Intent.ACTION_SEND);
        share.setClassName("com.learngraph.mobile", "com.learngraph.mobile.ShareReceiverActivity");
        share.setType("text/plain");
        if ("text".equals(mode)) {
            share.putExtra(Intent.EXTRA_TEXT, new SpannableString("LearnGraph rich text share fixture"));
        } else {
            Uri first = Uri.parse("content://com.learngraph.mobile.test.share-fixture/" +
                ("oversize".equals(mode) ? "oversize.bin" : "alpha.txt"));
            ClipData clip = ClipData.newUri(getContentResolver(), "LearnGraph fixture", first);
            if ("multiple".equals(mode)) {
                Uri second = Uri.parse("content://com.learngraph.mobile.test.share-fixture/beta.txt");
                ArrayList<Uri> files = new ArrayList<>();
                files.add(first); files.add(second);
                share.putParcelableArrayListExtra(Intent.EXTRA_STREAM, files);
                clip.addItem(new ClipData.Item(second));
            } else if (!"clip-only".equals(mode)) {
                share.putExtra(Intent.EXTRA_STREAM, first);
            }
            share.setClipData(clip);
            share.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        }
        startActivity(share);
        finish();
    }
}
