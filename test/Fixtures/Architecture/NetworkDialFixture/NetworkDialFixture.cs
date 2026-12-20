using System;
using System.Net;
using System.Net.Http;

public static class NetworkDialFixture
{
    public static HttpClient DirectConstructor() => new HttpClient();

    public static IPAddress[] DirectDns(string host) => Dns.GetHostAddresses(host);

    public static HttpClient GenericActivator() => Activator.CreateInstance<HttpClient>();

    public static T GenericConstructor<T>() where T : new() => new T();

    public static object HarmlessActivator() => Activator.CreateInstance<object>();
}
