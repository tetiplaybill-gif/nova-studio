// Disposable Windows CI fixture. PING never reconnects: a successful PING
// after a policy change means the already-open socket still passed traffic.
using System;
using System.IO;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Text;

class WindowsEgressClient
{
    const string Host = "api.github.com";
    static TcpClient client;
    static SslStream tls;
    static StreamReader reader;
    static void Close()
    {
        if (client != null) client.Close();
        client = null;
        reader = null;
        tls = null;
    }
    static void Connect(IPAddress ip)
    {
        Close();
        client = new TcpClient(ip.AddressFamily);
        var pending = client.BeginConnect(ip, 443, null, null);
        using (var wait = pending.AsyncWaitHandle)
        {
            if (!wait.WaitOne(3500)) throw new IOException("connect timeout");
            client.EndConnect(pending);
        }
        client.ReceiveTimeout = client.SendTimeout = 3500;
        tls = new SslStream(client.GetStream(), false);
        tls.ReadTimeout = tls.WriteTimeout = 3500;
        tls.AuthenticateAsClient(Host);
        reader = new StreamReader(tls, Encoding.ASCII);
    }
    static void Ping()
    {
        byte[] req = Encoding.ASCII.GetBytes("HEAD /zen HTTP/1.1\r\nHost: " + Host +
            "\r\nUser-Agent: NOVA-Guard-CI\r\nConnection: keep-alive\r\n\r\n");
        tls.Write(req, 0, req.Length);
        string status = reader.ReadLine();
        if (status == null || !status.StartsWith("HTTP/1.1 200 ")) throw new IOException("unexpected response");
        for (int i = 0; i < 100; i++)
        {
            string header = reader.ReadLine();
            if (header == "") return;
            if (header == null) break;
        }
        throw new IOException("incomplete response");
    }
    static void Main(string[] args)
    {
        IPAddress ip = IPAddress.Parse(args[0]);
        string cmd;
        while ((cmd = Console.ReadLine()) != null)
        {
            try
            {
                if (cmd == "OPEN") Connect(ip);
                else if (cmd != "PING") break;
                Ping();
                Console.WriteLine("OK");
            }
            catch (Exception) { Close(); Console.WriteLine("FAILED"); }
        }
        Close();
    }
}
