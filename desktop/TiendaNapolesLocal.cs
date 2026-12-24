using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class TiendaNapolesLocal
{
    private const string Product = "Tienda Nápoles Local";
    private const string AppName = "TiendaNapolesLocal.exe";
    private static readonly string Programs = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "Programs", "Tienda Napoles Local");
    private static readonly string Data = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "Tienda Napoles Local", "Data");
    private static readonly string Ledger = Path.Combine(Data, "ledger.json");
    private static readonly string Journal = Path.Combine(Data, "ledger-history.ndjson");
    private static readonly byte[] LoginEntropy = Encoding.UTF8.GetBytes("TiendaNapolesLocal:cash-drawer-v1");
    private static readonly object DiskLock = new object();
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 100000000 };
    private static Dictionary<string, string> Records = new Dictionary<string, string>();
    private static long Revision;
    private static long JournalOffset;
    private static string Printer;
    private static int Pin;
    private static WebView2 Browser;
    private static Form MainWindow;

    [STAThread]
    private static void Main(string[] args)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        if (!String.Equals(Path.GetFullPath(Application.ExecutablePath),
            Path.GetFullPath(Path.Combine(Programs, AppName)), StringComparison.OrdinalIgnoreCase))
        {
            Install();
            return;
        }
        Directory.CreateDirectory(Data);
        if (!RecoverLedger())
        {
            MessageBox.Show("No se puede verificar el historial protegido.\n" +
                "Los archivos locales se conservan en " + Data,
                Product, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        RunWindow(args);
    }

    private static void Install()
    {
        DialogResult choice = MessageBox.Show(
            "Se instalará Tienda Nápoles Local en tu usuario de Windows.\n" +
            "El programa guardará una copia protegida de los datos locales.",
            "Instalar " + Product, MessageBoxButtons.OKCancel, MessageBoxIcon.Information);
        if (choice != DialogResult.OK) return;
        try
        {
            Directory.CreateDirectory(Programs);
            string target = Path.Combine(Programs, AppName);
            if (!String.Equals(Path.GetFullPath(Application.ExecutablePath),
                Path.GetFullPath(target), StringComparison.OrdinalIgnoreCase))
                File.Copy(Application.ExecutablePath, target, true);
            ExtractBundle(AssemblyStream(), Programs);
            CreateShortcut();
            using (var key = Microsoft.Win32.Registry.CurrentUser.CreateSubKey(
                @"Software\Microsoft\Windows\CurrentVersion\Uninstall\TiendaNapolesLocal"))
            {
                key.SetValue("DisplayName", Product);
                key.SetValue("DisplayVersion", "1.0.1");
                key.SetValue("Publisher", "Tienda Nápoles");
                key.SetValue("InstallLocation", Programs);
                key.SetValue("UninstallString", "\"" + target + "\" --uninstall");
                key.SetValue("NoModify", 1, Microsoft.Win32.RegistryValueKind.DWord);
                key.SetValue("NoRepair", 1, Microsoft.Win32.RegistryValueKind.DWord);
            }
            Directory.CreateDirectory(Data);
            using (Process installedApp = Process.Start(
                new ProcessStartInfo(target) { UseShellExecute = true }))
            {
                if (installedApp == null)
                    throw new InvalidOperationException("Windows no inició la aplicación instalada.");
                try { installedApp.WaitForInputIdle(15000); }
                catch (InvalidOperationException) { }
                installedApp.Refresh();
                if (installedApp.HasExited)
                    throw new InvalidOperationException(
                        "La aplicación se cerró durante el inicio. Comprueba que Microsoft Edge WebView2 Runtime esté instalado.");
            }
        }
        catch (Exception error)
        {
            MessageBox.Show("No se completó la instalación.\n" + error.Message,
                "Instalar " + Product, MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private static Stream AssemblyStream()
    {
        Stream stream = typeof(TiendaNapolesLocal).Assembly.GetManifestResourceStream("napoles_bundle.zip");
        if (stream == null) throw new InvalidDataException("Falta el paquete de instalación.");
        return stream;
    }

    private static void ExtractBundle(Stream input, string directory)
    {
        using (var archive = new ZipArchive(input, ZipArchiveMode.Read, true))
        {
            foreach (ZipArchiveEntry entry in archive.Entries)
            {
                if (String.IsNullOrEmpty(entry.Name)) continue;
                string output = Path.GetFullPath(Path.Combine(directory, entry.FullName.Replace('/', Path.DirectorySeparatorChar)));
                string prefix = Path.GetFullPath(directory).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
                if (!output.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException("La instalación contiene una ruta no válida.");
                Directory.CreateDirectory(Path.GetDirectoryName(output));
                using (Stream source = entry.Open())
                using (var destination = new FileStream(output, FileMode.Create, FileAccess.Write, FileShare.None))
                {
                    source.CopyTo(destination);
                    destination.Flush(true);
                }
            }
        }
    }

    private static void CreateShortcut()
    {
        Type shellType = Type.GetTypeFromProgID("WScript.Shell");
        dynamic shell = Activator.CreateInstance(shellType);
        string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
        dynamic link = shell.CreateShortcut(Path.Combine(desktop, "Tienda Nápoles Local.lnk"));
        link.TargetPath = Path.Combine(Programs, AppName);
        link.WorkingDirectory = Programs;
        link.IconLocation = Path.Combine(Programs, "tienda-napoles.ico") + ",0";
        link.Description = Product;
        link.Save();
    }

    private static bool RecoverLedger()
    {
        lock (DiskLock)
        {
            if (!File.Exists(Ledger))
            {
                if (!File.Exists(Journal)) return true;
                ReplayJournal();
                return true;
            }
            if (TryLoadLedger(Ledger))
            {
                ReplayJournal();
                return true;
            }
            string previous = Ledger + ".previous";
            if (!TryLoadLedger(previous)) return false;
            ReplayJournal();
            return true;
        }
    }

    private static bool TryLoadLedger(string path)
    {
        try
        {
            var snapshot = Json.DeserializeObject(File.ReadAllText(path, Encoding.UTF8))
                as Dictionary<string, object>;
            if (snapshot == null || Convert.ToInt32(snapshot["format"]) != 1) return false;
            Revision = Convert.ToInt64(snapshot["revision"]);
            JournalOffset = Convert.ToInt64(snapshot["journalOffset"]);
            Printer = snapshot.ContainsKey("printer") ? snapshot["printer"] as string : null;
            Pin = snapshot.ContainsKey("pin") ? Convert.ToInt32(snapshot["pin"]) : 0;
            Records.Clear();
            foreach (var entry in snapshot["records"] as Dictionary<string, object>)
                Records[entry.Key] = entry.Value as string;
            return true;
        }
        catch
        {
            Records.Clear();
            Revision = 0;
            JournalOffset = 0;
            Printer = null;
            Pin = 0;
            return false;
        }
    }

    private static void ReplayJournal()
    {
        if (!File.Exists(Journal)) return;
        bool trimTail = false;
        using (var stream = new FileStream(Journal, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
        {
            bool endsWithNewline = stream.Length == 0;
            if (stream.Length > 0)
            {
                stream.Position = stream.Length - 1;
                endsWithNewline = stream.ReadByte() == 10;
            }
            if (JournalOffset > stream.Length) throw new InvalidDataException("El historial está incompleto.");
            stream.Position = JournalOffset;
            using (var reader = new StreamReader(stream, Encoding.UTF8, true, 4096, true))
            {
                string line;
                while ((line = reader.ReadLine()) != null)
                {
                    if (!endsWithNewline && reader.Peek() == -1) { trimTail = true; break; }
                    var item = Json.DeserializeObject(line) as Dictionary<string, object>;
                    if (item == null) throw new InvalidDataException("Una entrada del historial está dañada.");
                    long next = Convert.ToInt64(item["revision"]);
                    if (next <= Revision) continue;
                    if (next != Revision + 1) throw new InvalidDataException("Falta una revisión del historial.");
                    ApplyChanges(item["changes"] as object[]);
                    Revision = next;
                    JournalOffset += Encoding.UTF8.GetByteCount(line) + 1;
                }
            }
        }
        if (trimTail)
        {
            using (var stream = new FileStream(Journal, FileMode.Open, FileAccess.Write, FileShare.Read))
            {
                stream.SetLength(JournalOffset);
                stream.Flush(true);
            }
        }
        SaveSnapshot();
    }

    private static void ApplyChanges(object[] changes)
    {
        foreach (object raw in changes)
        {
            var item = raw as Dictionary<string, object>;
            if (item == null) throw new InvalidDataException("Cambio de historial no válido.");
            string key = Convert.ToString(item["key"]);
            if (item["value"] == null) Records.Remove(key);
            else Records[key] = Convert.ToString(item["value"]);
        }
    }

    private static Dictionary<string, object> Snapshot()
    {
        return new Dictionary<string, object> {
            {"format", 1}, {"revision", Revision}, {"journalOffset", JournalOffset},
            {"printer", Printer ?? ""}, {"pin", Pin}, {"records", Records}
        };
    }

    private static void SaveSnapshot()
    {
        byte[] bytes = Encoding.UTF8.GetBytes(Json.Serialize(Snapshot()));
        WriteThrough(AtomicReplace(Ledger, bytes), bytes);
    }

    private static string AtomicReplace(string path, byte[] bytes)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path));
        string temporary = path + ".next";
        WriteThrough(temporary, bytes);
        if (File.Exists(path))
        {
            string backup = path + ".previous";
            if (File.Exists(backup)) File.Delete(backup);
            File.Replace(temporary, path, backup, true);
        }
        else File.Move(temporary, path);
        return path;
    }

    private static void WriteThrough(string path, byte[] bytes)
    {
        using (var file = new FileStream(path, FileMode.Create, FileAccess.Write, FileShare.Read, 4096, FileOptions.WriteThrough))
        {
            file.Write(bytes, 0, bytes.Length);
            file.Flush(true);
        }
    }

    private static void RunWindow(string[] args)
    {
        if (args.Contains("--uninstall"))
        {
            DialogResult answer = MessageBox.Show(
                "Se quitará el programa. Tus cuentas, ventas e historial protegidos se conservarán.",
                "Desinstalar " + Product, MessageBoxButtons.OKCancel, MessageBoxIcon.Question);
            if (answer == DialogResult.OK)
            {
                try
                {
                    Microsoft.Win32.Registry.CurrentUser.DeleteSubKeyTree(
                        @"Software\Microsoft\Windows\CurrentVersion\Uninstall\TiendaNapolesLocal", false);
                    string shortcut = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Tienda Nápoles Local.lnk");
                    if (File.Exists(shortcut)) File.Delete(shortcut);
                    Process.Start(new ProcessStartInfo("cmd.exe", "/c timeout /t 2 /nobreak >nul & rd /s /q \"" + Programs + "\"")
                        { CreateNoWindow = true, UseShellExecute = false });
                }
                catch (Exception error) { MessageBox.Show(error.Message, Product); }
            }
            return;
        }
        MainWindow = new Form { Text = Product, Width = 1320, Height = 860, MinimumSize = new Size(920, 620),
            StartPosition = FormStartPosition.CenterScreen, Icon = new Icon(Path.Combine(Programs, "tienda-napoles.ico")) };
        Browser = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.FromArgb(16, 18, 22) };
        MainWindow.Controls.Add(Browser);
        string profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Tienda Napoles Local", "WebView2");
        MainWindow.Shown += async (sender, eventArgs) =>
        {
            try
            {
            var environment = await CoreWebView2Environment.CreateAsync(null, profile);
            await Browser.EnsureCoreWebView2Async(environment);
            Browser.CoreWebView2.Settings.AreDevToolsEnabled = false;
            Browser.CoreWebView2.Settings.AreDefaultContextMenusEnabled = false;
            Browser.CoreWebView2.Settings.IsStatusBarEnabled = false;
            Browser.CoreWebView2.SetVirtualHostNameToFolderMapping("napoles.local", Programs,
                CoreWebView2HostResourceAccessKind.Allow);
            Browser.CoreWebView2.WebMessageReceived += MessageReceived;
            Browser.CoreWebView2.NewWindowRequested += (source, navigation) =>
            {
                navigation.Handled = true;
                Uri target;
                if (Uri.TryCreate(navigation.Uri, UriKind.Absolute, out target) &&
                    (target.Scheme == Uri.UriSchemeHttps || target.Scheme == Uri.UriSchemeHttp))
                    Process.Start(new ProcessStartInfo(target.AbsoluteUri) { UseShellExecute = true });
            };
            Browser.CoreWebView2.NavigationStarting += (source, navigation) =>
            {
                Uri uri;
                if (!Uri.TryCreate(navigation.Uri, UriKind.Absolute, out uri) ||
                    (uri.Host != "napoles.local" && uri.Host != "login.microsoftonline.com"))
                    navigation.Cancel = true;
            };
            Browser.CoreWebView2.Navigate("https://napoles.local/admin.html");
            }
            catch (Exception error)
            {
                MessageBox.Show("Instala Microsoft Edge WebView2 Runtime y vuelve a abrir el programa.\n" +
                    error.Message, Product, MessageBoxButtons.OK, MessageBoxIcon.Error);
                MainWindow.Close();
            }
        };
        Application.Run(MainWindow);
    }

    private static async void MessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs eventArgs)
    {
        string id = "";
        try
        {
            var request = Json.DeserializeObject(eventArgs.WebMessageAsJson) as Dictionary<string, object>;
            id = Convert.ToString(request["id"]);
            string action = Convert.ToString(request["action"]);
            Dictionary<string, object> payload = request["payload"] as Dictionary<string, object>
                ?? new Dictionary<string, object>();
            if (action == "backupStatus") { Reply(id, new Dictionary<string, object> {{"revision",Revision}}); return; }
            if (action == "backupRead") { Reply(id, new Dictionary<string, object> {{"revision",Revision},{"changes",Records.Select(pair => new object[]{pair.Key,pair.Value}).ToArray()}}); return; }
            if (action == "backupCommit") { Commit(payload); Reply(id,true); return; }
            if (action == "loginEnroll")
            {
                OfflineLoginVault.Enroll(Value(payload,"username"), Value(payload,"pin"),
                    Value(payload,"token"), Value(payload,"userJson"));
                Reply(id,true); return;
            }
            if (action == "loginVerify")
            {
                var login = OfflineLoginVault.Verify(Value(payload,"username"),Value(payload,"pin"));
                Reply(id,new Dictionary<string,object>{{"status",login.Status},{"token",login.Token},
                    {"user",String.IsNullOrEmpty(login.UserJson)?null:Json.DeserializeObject(login.UserJson)}});
                return;
            }
            if (action == "loginForget") { OfflineLoginVault.Forget(Value(payload,"username")); Reply(id,true); return; }
            if (action == "drawerStatus") { Reply(id,new Dictionary<string,object>{{"configured",!String.IsNullOrWhiteSpace(Printer)},{"settings",DrawerSettings()}}); return; }
            if (action == "drawerPrinters") { Reply(id,new Dictionary<string,object>{{"settings",DrawerSettings()},{"printers",CashDrawerPrinter.InstalledPrinters()}}); return; }
            if (action == "drawerSave")
            {
                CommitSettings(Value(payload,"printer"),Convert.ToInt32(payload["pin"]));
                Reply(id,new Dictionary<string,object>{{"settings",DrawerSettings()}}); return;
            }
            if (action == "drawerOpen")
            {
                string selected = Value(payload,"printer");
                int selectedPin = Convert.ToInt32(payload["pin"]);
                await Task.Run(() => CashDrawerPrinter.Open(selected,selectedPin,DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()+2500));
                Reply(id,true); return;
            }
            throw new InvalidOperationException("Acción local desconocida.");
        }
        catch (Exception error) { ReplyError(id,error.Message); }
    }

    private static void CommitSettings(string printer, int pin)
    {
        lock (DiskLock)
        {
            Printer=printer;
            Pin=pin;
            SaveSnapshot();
        }
    }

    private static Dictionary<string,object> DrawerSettings()
    {
        return String.IsNullOrWhiteSpace(Printer)?null:new Dictionary<string,object>{{"printer",Printer},{"pin",Pin}};
    }

    private static string Value(Dictionary<string, object> values, string name)
    {
        return values.ContainsKey(name) ? Convert.ToString(values[name]) ?? "" : "";
    }

    private static void Commit(Dictionary<string, object> payload)
    {
        lock (DiskLock)
        {
            long expected = Convert.ToInt64(payload["expected"]);
            long next = Convert.ToInt64(payload["next"]);
            if (expected != Revision || next != Revision+1)
                throw new InvalidOperationException("El respaldo local cambió. Reinicia el programa.");
            object[] changes = payload["changes"] as object[];
            if (changes == null) throw new InvalidDataException("No se pudo guardar el cambio local.");
            var json = Json.Serialize(new Dictionary<string,object>{{"revision",next},{"changes",changes}}) + "\n";
            byte[] bytes = new UTF8Encoding(false).GetBytes(json);
            Directory.CreateDirectory(Data);
            using (var file = new FileStream(Journal,FileMode.Append,FileAccess.Write,FileShare.Read,4096,FileOptions.WriteThrough))
            {
                file.Write(bytes,0,bytes.Length);
                file.Flush(true);
                JournalOffset = file.Position;
            }
            ApplyChanges(changes);
            Revision = next;
            SaveSnapshot();
        }
    }

    private static void AppendJournal(long next, object[] changes)
    {
        byte[] bytes = new UTF8Encoding(false).GetBytes(
            Json.Serialize(new Dictionary<string,object>{{"revision",next},{"changes",changes}})+"\n");
        using (var file = new FileStream(Journal,FileMode.Append,FileAccess.Write,FileShare.Read,4096,FileOptions.WriteThrough))
        {
            file.Write(bytes,0,bytes.Length);
            file.Flush(true);
            JournalOffset=file.Position;
        }
    }

    private static void Reply(string id, object result)
    {
        var value = Json.Serialize(new Dictionary<string,object>{{"id",id},{"result",result}});
        Browser.CoreWebView2.PostWebMessageAsJson(value);
    }

    private static void ReplyError(string id, string error)
    {
        Browser.CoreWebView2.PostWebMessageAsJson(Json.Serialize(new Dictionary<string,object>{
            {"id",id},{"error",error}}));
    }
}
