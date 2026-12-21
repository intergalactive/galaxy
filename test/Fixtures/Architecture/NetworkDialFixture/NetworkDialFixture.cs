using System;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Threading.Tasks;

public static class NetworkDialFixture
{
    public static HttpClient DirectConstructor() => new HttpClient();

    public static IPAddress[] DirectDns(string host) => Dns.GetHostAddresses(host);

    public static HttpClient GenericActivator() => Activator.CreateInstance<HttpClient>();

    public static T GenericConstructor<T>() where T : new() => new T();

    public static object HarmlessActivator() => Activator.CreateInstance<object>();

    public static object TypedActivator() => Activator.CreateInstance(typeof(TcpClient), new object[] { AddressFamily.InterNetwork })!;

    public static UdpClient UdpConstructor() => new UdpClient();

    public static void UdpConnect(UdpClient client, IPEndPoint endpoint) => client.Connect(endpoint);

    public static int UdpSend(UdpClient client, byte[] bytes) => client.Send(bytes, bytes.Length);

    public static Task<int> UdpSendAsync(UdpClient client, byte[] bytes) => client.SendAsync(bytes, bytes.Length);

    public static int SocketSend(Socket socket, byte[] bytes) => socket.Send(bytes);

    // This fixture is scanned, never executed.
#pragma warning disable SYSLIB0014
    public static WebRequest LegacyCreate(Uri uri) => WebRequest.Create(uri);

    public static HttpWebRequest LegacyCreateHttp(Uri uri) => WebRequest.CreateHttp(uri);

    public static WebClient LegacyClient() => new WebClient();
#pragma warning restore SYSLIB0014

    public static WebRequest LegacyFactory(IWebRequestCreate factory, Uri uri) => factory.Create(uri);

    public static WebResponse LegacyResponse(HttpWebRequest request) => request.GetResponse();

    public static IAsyncResult LegacyRequestStream(WebRequest request) => request.BeginGetRequestStream(null, null);

    public static string LegacyDownload(WebClient client, Uri uri) => client.DownloadString(uri);

    public static Task<byte[]> LegacyUpload(WebClient client, Uri uri, byte[] data) => client.UploadDataTaskAsync(uri, data);

    public static WebClient LegacyActivator() => Activator.CreateInstance<WebClient>();
}
