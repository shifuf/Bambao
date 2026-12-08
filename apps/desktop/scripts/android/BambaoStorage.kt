package __PACKAGE__

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.Settings
import org.json.JSONObject
import java.io.File

class BambaoStorage(private val activity: Activity, private val notify: (String) -> Unit) {
    private var pending: String? = null
    companion object { const val REQUEST = 4817 }

    fun access(): Boolean = Build.VERSION.SDK_INT < 30 || Environment.isExternalStorageManager()

    fun requestAccess() {
        if (Build.VERSION.SDK_INT < 30 || access()) return
        try {
            activity.startActivity(Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, Uri.parse("package:${activity.packageName}")))
        } catch (_: Exception) {
            activity.startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
        }
    }

    fun pick(id: String, start: String) {
        if (pending != null) {
            respond(id, null, "A system folder picker is already open")
            return
        }
        pending = id
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or Intent.FLAG_GRANT_PREFIX_URI_PERMISSION)
        if (Build.VERSION.SDK_INT >= 26 && start.isNotBlank()) {
            val own = activity.dataDir.canonicalPath
            val path = File(start).canonicalPath
            val uri = when {
                path == own || path.startsWith("$own/") -> DocumentsContract.buildDocumentUri("${activity.packageName}.documents", "root" + path.removePrefix(own))
                path == "/storage/emulated/0" || path.startsWith("/storage/emulated/0/") -> DocumentsContract.buildDocumentUri("com.android.externalstorage.documents", "primary:" + path.removePrefix("/storage/emulated/0").trimStart('/'))
                else -> null
            }
            if (uri != null) intent.putExtra(DocumentsContract.EXTRA_INITIAL_URI, uri)
        }
        try { activity.startActivityForResult(intent, REQUEST) }
        catch (error: Exception) {
            pending = null
            respond(id, null, error.message ?: "System folder picker is unavailable")
        }
    }

    fun result(resultCode: Int, data: Intent?) {
        val id = pending ?: return
        pending = null
        val uri = data?.data
        if (resultCode != Activity.RESULT_OK || uri == null) { respond(id, null, null); return }
        try {
            val flags = ((data?.flags ?: 0) and (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION))
            activity.contentResolver.takePersistableUriPermission(uri, flags)
            val document = DocumentsContract.getTreeDocumentId(uri)
            val path = when (uri.authority) {
                "${activity.packageName}.documents" -> {
                    require(document == "root" || document.startsWith("root/")) { "Invalid Bambao directory" }
                    within(activity.dataDir, document.removePrefix("root").trimStart('/'))
                }
                "com.android.externalstorage.documents" -> {
                    val volume = document.substringBefore(':')
                    val relative = document.substringAfter(':', "")
                    val root = if (volume.equals("primary", true)) Environment.getExternalStorageDirectory()
                    else {
                        require(Regex("[A-Za-z0-9-]+").matches(volume)) { "Unsupported storage volume" }
                        File("/storage/$volume")
                    }
                    within(root, relative)
                }
                "com.android.providers.downloads.documents" -> {
                    require(document.startsWith("raw:")) { "Choose a local storage folder through the device's internal storage entry" }
                    File(document.removePrefix("raw:")).canonicalFile
                }
                else -> throw IllegalArgumentException("This provider has no local filesystem path. Choose a folder in device storage.")
            }
            require(path.isDirectory && path.canRead() && path.canWrite()) { "Bambao cannot read and write this folder. Enable all-files access in Android settings, then select the folder again." }
            respond(id, path.path, null)
        } catch (error: Exception) { respond(id, null, error.message ?: "Cannot access the selected folder") }
    }

    fun cancel() {
        pending?.let { respond(it, null, null) }
        pending = null
    }

    private fun within(root: File, relative: String): File {
        val base = root.canonicalFile
        val file = File(base, relative).canonicalFile
        require(file == base || file.path.startsWith(base.path + "/")) { "Folder is outside the selected storage volume" }
        return file
    }

    private fun respond(id: String, path: String?, error: String?) {
        val detail = JSONObject().put("id", id).put("path", path ?: JSONObject.NULL).put("error", error ?: JSONObject.NULL)
        notify("window.dispatchEvent(new CustomEvent('bambao:folder-picked',{detail:$detail}))")
    }
}
