using System;
using System.Diagnostics;
using System.IO;
using System.Text;

internal static class MoRemoteWindowsService
{
    private static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "probe") return 0;
        if (args.Length != 5 || args[2] != "run" || args[3] != "--data-dir") return 1;

        try
        {
            string ownerScript = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "moremote-windows-service-owner.cjs");
            var start = new ProcessStartInfo
            {
                FileName = args[0],
                Arguments = Quote(ownerScript) + " " + string.Join(" ", Array.ConvertAll(args, Quote), 1, args.Length - 1),
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            start.EnvironmentVariables["MOREMOTE_BACKGROUND_SERVICE"] = "1";

            // Task Scheduler observes the retained Node runtime's exit status.
            using (var child = Process.Start(start))
            {
                if (child == null) return 1;
                child.BeginOutputReadLine();
                child.BeginErrorReadLine();
                child.WaitForExit();
                return child.ExitCode;
            }
        }
        catch
        {
            return 1;
        }
    }

    private static string Quote(string value)
    {
        var quoted = new StringBuilder("\"");
        int slashes = 0;
        foreach (char character in value)
        {
            if (character == '\\')
            {
                slashes++;
                continue;
            }
            quoted.Append('\\', character == '"' ? 2 * slashes + 1 : slashes);
            quoted.Append(character);
            slashes = 0;
        }
        return quoted.Append('\\', 2 * slashes).Append('"').ToString();
    }
}
