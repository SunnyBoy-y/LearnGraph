package com.learngraph.mobile.fixture;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;

public class ShareFixtureProvider extends ContentProvider {
    @Override public boolean onCreate() { return true; }

    private File fixture(Uri uri) throws FileNotFoundException {
        String name = uri.getLastPathSegment();
        if (!"alpha.txt".equals(name) && !"beta.txt".equals(name) && !"oversize.bin".equals(name))
            throw new FileNotFoundException("Unknown fixture");
        File file = new File(getContext().getCacheDir(), name);
        if (!file.exists()) {
            try {
                if ("oversize.bin".equals(name)) {
                    try (RandomAccessFile output = new RandomAccessFile(file, "rw")) { output.setLength(15L * 1024 * 1024 + 1); }
                } else {
                    try (FileOutputStream output = new FileOutputStream(file)) {
                        output.write(("LearnGraph share fixture " + name).getBytes(StandardCharsets.UTF_8));
                    }
                }
            } catch (IOException error) { throw new FileNotFoundException(error.getMessage()); }
        }
        return file;
    }

    @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (!"r".equals(mode)) throw new FileNotFoundException("Read only");
        return ParcelFileDescriptor.open(fixture(uri), ParcelFileDescriptor.MODE_READ_ONLY);
    }
    @Override public Cursor query(Uri uri, String[] projection, String selection, String[] args, String sort) {
        try {
            File file = fixture(uri);
            MatrixCursor cursor = new MatrixCursor(new String[] { OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE });
            cursor.addRow(new Object[] { file.getName(), file.length() });
            return cursor;
        } catch (FileNotFoundException error) { return null; }
    }
    @Override public String getType(Uri uri) { return "oversize.bin".equals(uri.getLastPathSegment()) ? "application/octet-stream" : "text/plain"; }
    @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
    @Override public int delete(Uri uri, String selection, String[] args) { throw new UnsupportedOperationException(); }
    @Override public int update(Uri uri, ContentValues values, String selection, String[] args) { throw new UnsupportedOperationException(); }
}
