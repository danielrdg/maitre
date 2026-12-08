// The test stand-ins on Windows: maître spawns `herdr`, `claude`, `gh` and `git` without a shell, which
// only finds .exe files. Copied as <name>.exe, this runs what <name>.shim says (a program, then its first
// arguments) with the caller's own arguments after them. Built by scripts/run-tests.mjs.
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;

class Shim
{
    static int Main()
    {
        string[] shim = File.ReadAllLines(Path.ChangeExtension(Assembly.GetEntryAssembly().Location, ".shim"));
        // The caller's command line after argv[0], quoting untouched.
        string line = Environment.CommandLine;
        int end = line.StartsWith("\"") ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
        string rest = end <= 0 || end >= line.Length ? "" : line.Substring(end);
        // Git's sh would rewrite an argument such as /maitre into a Windows path.
        Environment.SetEnvironmentVariable("MSYS_NO_PATHCONV", "1");
        Environment.SetEnvironmentVariable("MSYS2_ARG_CONV_EXCL", "*");
        var start = new ProcessStartInfo(shim[0], shim[1] + rest) { UseShellExecute = false };
        using (var child = Process.Start(start))
        {
            child.WaitForExit();
            return child.ExitCode;
        }
    }
}
