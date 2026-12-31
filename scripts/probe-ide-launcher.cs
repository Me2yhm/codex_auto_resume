// Developer-only Windows launcher. Compiled only in a private fixture.
// Never invokes the real CLI with IDE-supplied arguments.
using System;
using System.Diagnostics;
using System.IO;
using System.Threading.Tasks;
class FixtureLauncher {
  // Small JSONL messages must cross both redirected pipes before EOF.
  // CopyToAsync alone can leave a FileStream write buffered indefinitely.
  static async Task Pump(Stream source, Stream destination, bool closeDestination) {
    byte[] buffer = new byte[16384];
    try {
      for (;;) {
        int count = await source.ReadAsync(buffer,0,buffer.Length);
        if (count == 0) break;
        await destination.WriteAsync(buffer,0,count);
        await destination.FlushAsync();
      }
    } finally {
      if (closeDestination) destination.Close();
    }
  }
  static int Main(string[] args) {
    try {
      string dir = AppDomain.CurrentDomain.BaseDirectory;
      string token = File.ReadAllText(Path.Combine(dir, "token.txt")).Trim();
      if (token.Length < 32 || token != Environment.GetEnvironmentVariable("CAR_IDE_PROBE_TOKEN")) return 2;
      string[] expected = {"-c","features.code_mode_host=true","-c","features.windows_sandbox_service=true","app-server","--analytics-default-enabled"};
      if (args.Length != expected.Length) return 2;
      for (int i=0;i<args.Length;i++) if(args[i]!=expected[i]) return 2;
      string node = File.ReadAllText(Path.Combine(dir,"node-path.txt")).Trim();
      if (!Path.IsPathRooted(node) || !File.Exists(node)) return 2;
      var start = new ProcessStartInfo(node, "\"" + Path.Combine(dir,"probe-ide-bridge.cjs") + "\"");
      start.UseShellExecute=false; start.CreateNoWindow=true;
      start.RedirectStandardInput=true; start.RedirectStandardOutput=true; start.RedirectStandardError=true;
      using(var child=Process.Start(start)) {
        var incoming=Pump(Console.OpenStandardInput(),child.StandardInput.BaseStream,true);
        var outgoing=Pump(child.StandardOutput.BaseStream,Console.OpenStandardOutput(),false);
        var errors=Pump(child.StandardError.BaseStream,Console.OpenStandardError(),false);
        child.WaitForExit();
        Task.WaitAll(new Task[]{outgoing,errors},3000);
        return child.ExitCode;
      }
    } catch { Console.Error.WriteLine("Isolated IDE fixture launcher refused or failed."); return 2; }
  }
}
