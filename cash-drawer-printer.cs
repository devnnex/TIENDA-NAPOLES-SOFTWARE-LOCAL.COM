using System;
using System.ComponentModel;
using System.Drawing.Printing;
using System.Runtime.InteropServices;

// Envia exclusivamente el pulso ESC/POS al cajon conectado a una impresora
// instalada en Windows. El spooler resuelve USB, red y puertos serie.
public static class CashDrawerPrinter
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DocInfo
    {
        [MarshalAs(UnmanagedType.LPWStr)] public string Name;
        [MarshalAs(UnmanagedType.LPWStr)] public string OutputFile;
        [MarshalAs(UnmanagedType.LPWStr)] public string DataType;
    }

    [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool OpenPrinter(string name, out IntPtr printer, IntPtr defaults);

    [DllImport("winspool.drv", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ClosePrinter(IntPtr printer);

    [DllImport("winspool.drv", EntryPoint = "StartDocPrinterW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern int StartDocPrinter(IntPtr printer, int level, ref DocInfo info);

    [DllImport("winspool.drv", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool EndDocPrinter(IntPtr printer);

    [DllImport("winspool.drv", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool StartPagePrinter(IntPtr printer);

    [DllImport("winspool.drv", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool EndPagePrinter(IntPtr printer);

    [DllImport("winspool.drv", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AbortPrinter(IntPtr printer);

    [DllImport("winspool.drv", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool WritePrinter(IntPtr printer, byte[] data, int count, out int written);

    public static string[] InstalledPrinters()
    {
        var names = new System.Collections.Generic.List<string>();
        foreach (string name in PrinterSettings.InstalledPrinters) names.Add(name);
        return names.ToArray();
    }

    public static void Open(string name, int pin)
    {
        Open(name, pin, new WindowsSpooler());
    }

    public static void Open(string name, int pin, double expiresAt)
    {
        Open(name, pin, new WindowsSpooler(), expiresAt);
    }

    // Mantiene comprobable el ciclo RAW sin enviar ordenes a hardware en las pruebas.
    internal interface ISpooler
    {
        void Open(string name);
        void StartDocument();
        void StartPage();
        void Write(byte[] command);
        void EndPage();
        void EndDocument();
        void Abort();
        void Close();
    }

    internal static void Open(string name, int pin, ISpooler spooler)
    {
        Open(name, pin, spooler, null);
    }

    internal static void Open(string name, int pin, ISpooler spooler, double? expiresAt)
    {
        Open(name, pin, spooler, expiresAt, delegate { return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); });
    }

    internal static void Open(string name, int pin, ISpooler spooler, double? expiresAt, Func<double> nowMilliseconds)
    {
        if (pin != 0 && pin != 1) throw new ArgumentOutOfRangeException("pin");
        // OpenPrinter comprueba solo la impresora elegida. Enumerarlas todas en cada
        // pulso tambien consulta impresoras remotas/desconectadas y retrasa la caja.
        // Un nombre nulo abre el servidor de impresion local, no una impresora.
        if (string.IsNullOrWhiteSpace(name)) throw new ArgumentException("Selecciona una impresora.", "name");
        if (expiresAt.HasValue && (double.IsNaN(expiresAt.Value) || double.IsInfinity(expiresAt.Value)))
            throw new ArgumentOutOfRangeException("expiresAt");
        ConfirmDeadline(expiresAt, nowMilliseconds);

        spooler.Open(name);
        bool documentStarted = false;
        try
        {
            spooler.StartDocument();
            documentStarted = true;
            spooler.StartPage();
            // ESC p m t1 t2: pin 2/5, pulso de 100 ms y pausa de 100 ms.
            byte[] command = { 0x1B, 0x70, (byte)pin, 0x32, 0x32 };
            // OpenPrinter/StartDoc/StartPage tambien pueden bloquear en Windows.
            ConfirmDeadline(expiresAt, nowMilliseconds);
            spooler.Write(command);
            spooler.EndPage();
            spooler.EndDocument();
            documentStarted = false;
        }
        finally
        {
            // Nunca reintentar un pulso: el dispositivo podria haberlo recibido.
            try { if (documentStarted) spooler.Abort(); }
            finally { spooler.Close(); }
        }
    }

    private static void ConfirmDeadline(double? expiresAt, Func<double> nowMilliseconds)
    {
        if (expiresAt.HasValue && expiresAt.Value <= nowMilliseconds())
            throw new TimeoutException("La orden de apertura vencio antes de enviar el pulso.");
    }

    private sealed class WindowsSpooler : ISpooler
    {
        private IntPtr printer;

        public void Open(string name)
        {
            if (!OpenPrinter(name, out printer, IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error());
        }

        public void StartDocument()
        {
            var info = new DocInfo { Name = "Tienda Napoles - abrir cajon", DataType = "RAW" };
            if (StartDocPrinter(printer, 1, ref info) == 0) throw new Win32Exception(Marshal.GetLastWin32Error());
        }

        public void StartPage()
        {
            if (!StartPagePrinter(printer)) throw new Win32Exception(Marshal.GetLastWin32Error());
        }

        public void Write(byte[] command)
        {
            int written;
            if (!WritePrinter(printer, command, command.Length, out written))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            if (written != command.Length)
                throw new Win32Exception(29, "Windows no acepto la orden completa de apertura.");
        }

        public void EndPage()
        {
            if (!EndPagePrinter(printer)) throw new Win32Exception(Marshal.GetLastWin32Error());
        }

        public void EndDocument()
        {
            if (!EndDocPrinter(printer)) throw new Win32Exception(Marshal.GetLastWin32Error());
        }

        public void Abort() { AbortPrinter(printer); }
        public void Close() { ClosePrinter(printer); }
    }
}
