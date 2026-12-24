# astral-admin-proxy.ps1 (proxy local da aba Contas do plugin kore-astralhub-wizard)
# Escuta em 127.0.0.1:41991 e repassa a allowlist /api/astral/* para o admin do
# AstralHub em 127.0.0.1:4319 com Origin loopback (o admin rejeita o Origin do
# renderer do Kore). Nao depende do daemon do Kore nem de D:\Kore\source:
# funciona com qualquer Kore 1.0.20+ sem recompilar o Kore.exe.
#
# Instalado pelo install-watcher.bat / install.bat em %LOCALAPPDATA%\AstralHubWatcher
# e iniciado no logon pelo atalho AstralHubAdminProxy.lnk no Startup.
# Mesma politica do proxy do daemon: Host loopback, Origin permitido (null,
# file://, app://, oc://, opencode://, tauri:// ou http loopback), allowlist
# estrita de rotas e token admin (ASTRAL_ADMIN_TOKEN) so no upstream.
#
# Variaveis de ambiente opcionais (teste/depuracao):
#   ASTRAL_PROXY_PORT (41991), ASTRAL_ADMIN_PORT (4319), ASTRAL_ADMIN_TOKEN,
#   ASTRAL_PROXY_DEBUG=1.

$ErrorActionPreference = 'Stop'

$port = 41991
$upstream = 4319
if ($env:ASTRAL_PROXY_PORT -match '^\d+$') { $port = [int]$env:ASTRAL_PROXY_PORT }
if ($env:ASTRAL_ADMIN_PORT -match '^\d+$') { $upstream = [int]$env:ASTRAL_ADMIN_PORT }
$debug = ($env:ASTRAL_PROXY_DEBUG -eq '1')

$logDir = Join-Path $env:LOCALAPPDATA 'AstralHubWatcher'
if (-not $env:LOCALAPPDATA) { $logDir = Join-Path $env:TEMP 'AstralHubWatcher' }
try { if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null } } catch {}
$logPath = Join-Path $logDir 'astral-admin-proxy.log'

$source = @'
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace AstralLocalProxy
{
    public static class Server
    {
        static readonly string[] Providers = new string[] {
            "opencode", "tokenharbor", "nvidia", "sandbase", "tokenrouter", "numes", "ccode"
        };
        const int MaxBody = 256 * 1024;
        const int MaxResponse = 4 * 1024 * 1024;
        const int ProxyTimeoutMs = 15000;
        const int LoginTimeoutMs = 40000;

        static int upstreamPort = 4319;
        static string logPath = "";
        static bool debug = false;
        static readonly object logLock = new object();

        static void Log(string msg)
        {
            if (string.IsNullOrEmpty(logPath)) return;
            try
            {
                lock (logLock)
                {
                    File.AppendAllText(logPath,
                        "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] " + msg + "\r\n",
                        new UTF8Encoding(false));
                }
            }
            catch { }
        }

        public static int Run(int port, int upstream, string logFile, bool debugLog)
        {
            upstreamPort = upstream;
            logPath = logFile;
            debug = debugLog;

            bool created = false;
            Mutex mutex = new Mutex(true, "Global\\AstralHubAdminProxy-" + port.ToString(CultureInfo.InvariantCulture), out created);
            if (!created)
            {
                return 0;
            }
            TcpListener listener = null;
            try
            {
                listener = new TcpListener(IPAddress.Loopback, port);
                listener.Start();
                Log("listening on 127.0.0.1:" + port + " -> 127.0.0.1:" + upstream);
                while (true)
                {
                    TcpClient client = listener.AcceptTcpClient();
                    ThreadPool.QueueUserWorkItem(HandleClient, client);
                }
            }
            catch (Exception ex)
            {
                Log("fatal: " + ex.Message);
                try { if (listener != null) listener.Stop(); } catch { }
                return 2;
            }
        }

        static bool IsAllowedHost(string host)
        {
            if (string.IsNullOrEmpty(host)) return true;
            string low = host.Trim().ToLowerInvariant();
            int colon = low.IndexOf(':');
            string name = colon >= 0 ? low.Substring(0, colon) : low;
            if (name != "127.0.0.1" && name != "localhost") return false;
            if (colon >= 0)
            {
                string p = low.Substring(colon + 1);
                if (p.Length < 1 || p.Length > 5) return false;
                for (int i = 0; i < p.Length; i++)
                {
                    if (p[i] < '0' || p[i] > '9') return false;
                }
            }
            return true;
        }

        static bool IsAllowedOrigin(string origin)
        {
            if (string.IsNullOrEmpty(origin)) return true;
            string low = origin.Trim().ToLowerInvariant();
            if (low == "null") return true;
            if (low.StartsWith("file://", StringComparison.Ordinal)) return true;
            if (low.StartsWith("app://", StringComparison.Ordinal)) return true;
            if (low.StartsWith("oc://", StringComparison.Ordinal)) return true;
            if (low.StartsWith("opencode://", StringComparison.Ordinal)) return true;
            if (low.StartsWith("tauri://", StringComparison.Ordinal)) return true;
            if (low.StartsWith("http://127.0.0.1:", StringComparison.Ordinal) || low.StartsWith("http://localhost:", StringComparison.Ordinal))
            {
                string rest = low.Substring(low.IndexOf("://", StringComparison.Ordinal) + 3);
                int colon = rest.IndexOf(':');
                if (colon <= 0 || colon != rest.LastIndexOf(':')) return false;
                string hostPart = rest.Substring(0, colon);
                if (hostPart != "127.0.0.1" && hostPart != "localhost") return false;
                string p = rest.Substring(colon + 1);
                if (p.Length < 1 || p.Length > 5) return false;
                for (int i = 0; i < p.Length; i++)
                {
                    if (p[i] < '0' || p[i] > '9') return false;
                }
                return true;
            }
            return false;
        }

        static void HandleClient(object state)
        {
            TcpClient client = (TcpClient)state;
            try
            {
                client.NoDelay = true;
                client.ReceiveTimeout = 15000;
                client.SendTimeout = 15000;
                NetworkStream ns = client.GetStream();

                byte[] head;
                byte[] leftover;
                if (!ReadHead(ns, out head, out leftover)) return;

                string headText = Encoding.ASCII.GetString(head);
                string[] lines = headText.Split(new string[] { "\r\n" }, StringSplitOptions.None);
                if (lines.Length == 0) return;
                string[] rl = lines[0].Split(' ');
                if (rl.Length < 3)
                {
                    SendJson(ns, 400, ErrorJson("Requisicao invalida.", "invalid_request"), null);
                    return;
                }
                string method = rl[0].ToUpperInvariant();
                string target = rl[1];

                int contentLength = -1;
                bool badLength = false;
                string host = null;
                string origin = null;
                for (int i = 1; i < lines.Length; i++)
                {
                    if (lines[i].Length == 0) continue;
                    int colon = lines[i].IndexOf(':');
                    if (colon <= 0) continue;
                    string hn = lines[i].Substring(0, colon).Trim();
                    string hv = lines[i].Substring(colon + 1).Trim();
                    if (hn.Equals("Content-Length", StringComparison.OrdinalIgnoreCase))
                    {
                        int parsed;
                        if (!int.TryParse(hv, NumberStyles.None, CultureInfo.InvariantCulture, out parsed) || parsed < 0) badLength = true;
                        else contentLength = parsed;
                    }
                    else if (hn.Equals("Host", StringComparison.OrdinalIgnoreCase)) host = hv;
                    else if (hn.Equals("Origin", StringComparison.OrdinalIgnoreCase)) origin = hv;
                }
                string corsOrigin = string.IsNullOrEmpty(origin) ? null : origin;
                if (!IsAllowedHost(host) || !IsAllowedOrigin(corsOrigin))
                {
                    Log("blocked origin/host: origin=" + (origin == null ? "-" : origin) + " host=" + (host == null ? "-" : host));
                    SendJson(ns, 403, ErrorJson("Origem ou Host nao autorizado.", "forbidden_origin"), null);
                    return;
                }

                if (method == "OPTIONS")
                {
                    SendPreflight(ns, corsOrigin);
                    return;
                }

                if (badLength)
                {
                    SendJson(ns, 400, ErrorJson("Content-Length invalido.", "invalid_request"), corsOrigin);
                    return;
                }
                if (contentLength < 0) contentLength = 0;
                if (contentLength > MaxBody)
                {
                    SendJson(ns, 413, ErrorJson("Corpo grande demais para o proxy AstralHub.", "payload_too_large"), corsOrigin);
                    return;
                }
                byte[] bodyBytes = ReadBody(ns, leftover, contentLength);
                if (bodyBytes == null) return;

                string path = target;
                int q = path.IndexOf('?');
                if (q >= 0) path = path.Substring(0, q);

                string upstreamPath;
                int errStatus;
                string errCode;
                string errMsg;
                if (!MapPath(method, path, out upstreamPath, out errStatus, out errCode, out errMsg))
                {
                    SendJson(ns, errStatus, ErrorJson(errMsg, errCode), corsOrigin);
                    return;
                }

                byte[] upstreamBody = null;
                if (method == "POST" || method == "PATCH" || method == "DELETE")
                {
                    if (method == "DELETE")
                    {
                        if (bodyBytes.Length > 0) upstreamBody = bodyBytes;
                    }
                    else if (bodyBytes.Length == 0)
                    {
                        upstreamBody = Encoding.UTF8.GetBytes("{}");
                    }
                    else
                    {
                        if (!IsJsonObject(bodyBytes))
                        {
                            SendJson(ns, 400, ErrorJson("JSON invalido.", "invalid_request"), corsOrigin);
                            return;
                        }
                        upstreamBody = bodyBytes;
                    }
                }

                if (debug) Log(method + " " + path + " -> " + upstreamPath + " body=" + (upstreamBody == null ? 0 : upstreamBody.Length));
                Forward(ns, method, upstreamPath, upstreamBody, corsOrigin);
            }
            catch (Exception ex)
            {
                Log("handle: " + ex.Message);
            }
            finally
            {
                try { client.Close(); } catch { }
            }
        }

        static bool ReadHead(NetworkStream ns, out byte[] head, out byte[] leftover)
        {
            head = null;
            leftover = null;
            MemoryStream ms = new MemoryStream();
            byte[] buf = new byte[4096];
            int state = 0;
            while (ms.Length < 32768)
            {
                int n;
                try { n = ns.Read(buf, 0, buf.Length); }
                catch { return false; }
                if (n <= 0) return false;
                for (int i = 0; i < n; i++)
                {
                    byte b = buf[i];
                    ms.WriteByte(b);
                    if (state == 0) { if (b == 13) state = 1; }
                    else if (state == 1) { if (b == 10) state = 2; else if (b == 13) state = 1; else state = 0; }
                    else if (state == 2) { if (b == 13) state = 3; else state = 0; }
                    else if (state == 3) { if (b == 10) state = 4; else if (b == 13) state = 3; else state = 0; }
                    if (state == 4)
                    {
                        byte[] all = ms.ToArray();
                        int headLen = all.Length - 4;
                        head = new byte[headLen];
                        Buffer.BlockCopy(all, 0, head, 0, headLen);
                        int rem = n - i - 1;
                        leftover = new byte[rem];
                        if (rem > 0) Buffer.BlockCopy(buf, i + 1, leftover, 0, rem);
                        return true;
                    }
                }
            }
            return false;
        }

        static byte[] ReadBody(NetworkStream ns, byte[] leftover, int len)
        {
            if (len == 0) return new byte[0];
            byte[] body = new byte[len];
            int have = Math.Min(leftover.Length, len);
            if (have > 0) Buffer.BlockCopy(leftover, 0, body, 0, have);
            while (have < len)
            {
                int n;
                try { n = ns.Read(body, have, len - have); }
                catch { return null; }
                if (n <= 0) return null;
                have += n;
            }
            return body;
        }

        static bool IsSegment(string s)
        {
            if (s.Length < 1 || s.Length > 80) return false;
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
                    || c == '_' || c == '.' || c == '@' || c == '-';
                if (!ok) return false;
            }
            return true;
        }

        static bool MapPath(string method, string path, out string up, out int status, out string code, out string msg)
        {
            up = null;
            status = 404;
            code = "astral_route_unknown";
            msg = "Rota do proxy AstralHub desconhecida.";
            const string prefix = "/api/astral/";
            if (!path.StartsWith(prefix, StringComparison.Ordinal)) return false;
            string rest = path.Substring(prefix.Length);
            if (rest.Length == 0 || rest.IndexOf('\\') >= 0 || rest.IndexOf("//", StringComparison.Ordinal) >= 0)
            {
                status = 400; code = "invalid_request"; msg = "Caminho do proxy AstralHub invalido.";
                return false;
            }
            string[] parts = rest.Split('/');
            for (int i = 0; i < parts.Length; i++)
            {
                if (parts[i].Length == 0 || parts[i] == "." || parts[i] == "..")
                {
                    status = 400; code = "invalid_request"; msg = "Caminho do proxy AstralHub invalido.";
                    return false;
                }
            }
            string head = parts[0];
            if (head == "accounts")
            {
                if (parts.Length == 1)
                {
                    if (method == "GET" || method == "POST") { up = "/api/accounts"; return true; }
                    status = 405; code = "method_not_allowed"; msg = "Metodo nao permitido em /api/accounts.";
                    return false;
                }
                if (!IsSegment(parts[1]))
                {
                    status = 400; code = "invalid_request"; msg = "ID de conta invalido.";
                    return false;
                }
                string id = parts[1];
                if (parts.Length == 2)
                {
                    if (method == "PATCH" || method == "DELETE") { up = "/api/accounts/" + id; return true; }
                    status = 405; code = "method_not_allowed"; msg = "Metodo nao permitido em /api/accounts/:id.";
                    return false;
                }
                if (parts.Length == 3 && (parts[2] == "test" || parts[2] == "suspend"))
                {
                    if (method == "POST") { up = "/api/accounts/" + id + "/" + parts[2]; return true; }
                    status = 405; code = "method_not_allowed"; msg = "Metodo nao permitido em /api/accounts/:id/" + parts[2] + ".";
                    return false;
                }
                return false;
            }
            if (head == "providers")
            {
                if (parts.Length == 1)
                {
                    if (method == "GET") { up = "/api/providers"; return true; }
                    status = 405; code = "method_not_allowed"; msg = "Metodo nao permitido em /api/providers.";
                    return false;
                }
                if (parts.Length == 2 && Array.IndexOf(Providers, parts[1]) >= 0)
                {
                    if (method == "PATCH") { up = "/api/providers/" + parts[1]; return true; }
                    status = 405; code = "method_not_allowed"; msg = "Metodo nao permitido em /api/providers/:provider.";
                    return false;
                }
                return false;
            }
            if (head == "login" && parts.Length == 3 && parts[1] == "opencode")
            {
                string action = parts[2];
                if (action == "start") { if (method == "POST") { up = "/api/login/opencode/start"; return true; } }
                else if (action == "state") { if (method == "GET") { up = "/api/login/opencode/state"; return true; } }
                else if (action == "cancel") { if (method == "POST") { up = "/api/login/opencode/cancel"; return true; } }
                else return false;
                status = 405; code = "method_not_allowed"; msg = "Metodo nao permitido no login OpenCode.";
                return false;
            }
            return false;
        }

        static bool IsJsonObject(byte[] raw)
        {
            try
            {
                string text = Encoding.UTF8.GetString(raw);
                JavaScriptSerializer ser = new JavaScriptSerializer();
                ser.MaxJsonLength = MaxBody;
                object obj = ser.DeserializeObject(text);
                return obj is Dictionary<string, object>;
            }
            catch
            {
                return false;
            }
        }

        static string ErrorJson(string message, string code)
        {
            JavaScriptSerializer ser = new JavaScriptSerializer();
            Dictionary<string, object> obj = new Dictionary<string, object>();
            obj["ok"] = false;
            obj["error"] = message;
            obj["code"] = code;
            return ser.Serialize(obj);
        }

        static void AppendCors(StringBuilder sb, string origin)
        {
            if (!string.IsNullOrEmpty(origin))
            {
                sb.Append("Access-Control-Allow-Origin: ").Append(origin).Append("\r\n");
                sb.Append("Vary: Origin\r\n");
            }
            sb.Append("Access-Control-Allow-Methods: GET, POST, PATCH, DELETE, OPTIONS\r\n");
            sb.Append("Access-Control-Allow-Headers: Content-Type, X-OpenNexus, X-Kore, X-Kore-Token\r\n");
            sb.Append("Access-Control-Expose-Headers: X-Kore-Astral-Proxy\r\n");
            sb.Append("X-Kore-Astral-Proxy: local\r\n");
        }

        static void SendJson(NetworkStream ns, int status, string json, string origin)
        {
            byte[] body = Encoding.UTF8.GetBytes(json);
            StringBuilder sb = new StringBuilder();
            sb.Append("HTTP/1.1 ").Append(status.ToString(CultureInfo.InvariantCulture)).Append(' ').Append(Reason(status)).Append("\r\n");
            sb.Append("Content-Type: application/json; charset=utf-8\r\n");
            AppendCors(sb, origin);
            sb.Append("Cache-Control: no-store\r\n");
            sb.Append("Content-Length: ").Append(body.Length.ToString(CultureInfo.InvariantCulture)).Append("\r\n");
            sb.Append("Connection: close\r\n\r\n");
            byte[] head = Encoding.ASCII.GetBytes(sb.ToString());
            try
            {
                ns.Write(head, 0, head.Length);
                if (body.Length > 0) ns.Write(body, 0, body.Length);
                ns.Flush();
            }
            catch { }
        }

        static void SendPreflight(NetworkStream ns, string origin)
        {
            StringBuilder sb = new StringBuilder();
            sb.Append("HTTP/1.1 204 No Content\r\n");
            AppendCors(sb, origin);
            sb.Append("Access-Control-Max-Age: 600\r\n");
            sb.Append("Cache-Control: no-store\r\n");
            sb.Append("Connection: close\r\n\r\n");
            byte[] head = Encoding.ASCII.GetBytes(sb.ToString());
            try { ns.Write(head, 0, head.Length); ns.Flush(); } catch { }
        }

        static string Reason(int status)
        {
            switch (status)
            {
                case 200: return "OK";
                case 201: return "Created";
                case 202: return "Accepted";
                case 204: return "No Content";
                case 304: return "Not Modified";
                case 400: return "Bad Request";
                case 401: return "Unauthorized";
                case 403: return "Forbidden";
                case 404: return "Not Found";
                case 405: return "Method Not Allowed";
                case 409: return "Conflict";
                case 413: return "Payload Too Large";
                case 422: return "Unprocessable Entity";
                case 429: return "Too Many Requests";
                case 500: return "Internal Server Error";
                case 502: return "Bad Gateway";
                case 503: return "Service Unavailable";
                case 504: return "Gateway Timeout";
                default: return "Status";
            }
        }

        static void Forward(NetworkStream clientStream, string method, string upstreamPath, byte[] body, string origin)
        {
            string adminToken = Environment.GetEnvironmentVariable("ASTRAL_ADMIN_TOKEN");
            int timeoutMs = upstreamPath.StartsWith("/api/login/opencode/", StringComparison.Ordinal) ? LoginTimeoutMs : ProxyTimeoutMs;
            TcpClient up = new TcpClient();
            try
            {
                IAsyncResult ar = up.BeginConnect("127.0.0.1", upstreamPort, null, null);
                if (!ar.AsyncWaitHandle.WaitOne(3000, false))
                {
                    SendJson(clientStream, 503, ErrorJson("AstralHub offline ou inacessivel em 127.0.0.1:" + upstreamPort + ".", "astral_offline"), origin);
                    return;
                }
                try { up.EndConnect(ar); }
                catch (Exception ex)
                {
                    SendJson(clientStream, 503, ErrorJson("AstralHub offline ou inacessivel em 127.0.0.1:" + upstreamPort + ". " + ex.Message, "astral_offline"), origin);
                    return;
                }
                up.ReceiveTimeout = timeoutMs;
                up.SendTimeout = timeoutMs;
                NetworkStream us = up.GetStream();

                StringBuilder req = new StringBuilder();
                req.Append(method).Append(' ').Append(upstreamPath).Append(" HTTP/1.1\r\n");
                req.Append("Host: 127.0.0.1:").Append(upstreamPort.ToString(CultureInfo.InvariantCulture)).Append("\r\n");
                req.Append("Accept: application/json\r\n");
                req.Append("Origin: http://127.0.0.1:").Append(upstreamPort.ToString(CultureInfo.InvariantCulture)).Append("\r\n");
                req.Append("User-Agent: Kore-AstralLocalProxy/1\r\n");
                req.Append("Connection: close\r\n");
                if (!string.IsNullOrEmpty(adminToken)) req.Append("Authorization: Bearer ").Append(adminToken).Append("\r\n");
                if (body != null)
                {
                    req.Append("Content-Type: application/json\r\n");
                    req.Append("Content-Length: ").Append(body.Length.ToString(CultureInfo.InvariantCulture)).Append("\r\n");
                }
                req.Append("\r\n");
                byte[] reqHead = Encoding.ASCII.GetBytes(req.ToString());
                us.Write(reqHead, 0, reqHead.Length);
                if (body != null && body.Length > 0) us.Write(body, 0, body.Length);
                us.Flush();

                // Le a cabecalho da resposta ate \r\n\r\n.
                MemoryStream respBuf = new MemoryStream();
                byte[] buf = new byte[16384];
                int headEnd = -1;
                while (headEnd < 0)
                {
                    int n;
                    try { n = us.Read(buf, 0, buf.Length); }
                    catch (IOException ex)
                    {
                        SendJson(clientStream, 504, ErrorJson("AstralHub nao respondeu a tempo em 127.0.0.1:" + upstreamPort + ". " + ex.Message, "astral_timeout"), origin);
                        return;
                    }
                    if (n <= 0) break;
                    if (respBuf.Length + n > 65536)
                    {
                        SendJson(clientStream, 502, ErrorJson("Resposta invalida do AstralHub.", "astral_bad_response"), origin);
                        return;
                    }
                    respBuf.Write(buf, 0, n);
                    headEnd = FindHeaderEnd(respBuf.GetBuffer(), (int)respBuf.Length);
                }
                if (headEnd < 0)
                {
                    SendJson(clientStream, 502, ErrorJson("Resposta invalida do AstralHub.", "astral_bad_response"), origin);
                    return;
                }

                byte[] partial = respBuf.ToArray();
                string respHead = Encoding.ASCII.GetString(partial, 0, headEnd);
                string[] hl = respHead.Split(new string[] { "\r\n" }, StringSplitOptions.None);
                int status = 502;
                string statusText = "Bad Gateway";
                if (hl.Length > 0)
                {
                    string[] sl = hl[0].Split(' ');
                    if (sl.Length >= 2) int.TryParse(sl[1], NumberStyles.None, CultureInfo.InvariantCulture, out status);
                    if (sl.Length >= 3) statusText = string.Join(" ", sl, 2, sl.Length - 2);
                }
                string ctype = "application/json; charset=utf-8";
                long respContentLength = -1;
                bool chunked = false;
                for (int i = 1; i < hl.Length; i++)
                {
                    int c = hl[i].IndexOf(':');
                    if (c <= 0) continue;
                    string hn = hl[i].Substring(0, c).Trim().ToLowerInvariant();
                    string hv = hl[i].Substring(c + 1).Trim();
                    if (hn == "content-type" && hv.Length > 0)
                    {
                        ctype = hv.ToLowerInvariant().StartsWith("application/json") ? hv : "application/json; charset=utf-8";
                    }
                    else if (hn == "content-length")
                    {
                        long parsed;
                        if (long.TryParse(hv, NumberStyles.None, CultureInfo.InvariantCulture, out parsed) && parsed >= 0) respContentLength = parsed;
                    }
                    else if (hn == "transfer-encoding" && hv.ToLowerInvariant().IndexOf("chunked", StringComparison.Ordinal) >= 0)
                    {
                        chunked = true;
                    }
                }
                if (status == 204 || status == 304) respContentLength = 0;
                if (respContentLength > MaxResponse)
                {
                    SendJson(clientStream, 502, ErrorJson("Resposta do AstralHub grande demais.", "astral_response_too_large"), origin);
                    return;
                }
                if (chunked)
                {
                    // Repassa o corpo chunked cru; le ate o upstream fechar.
                    while (true)
                    {
                        int n;
                        try { n = us.Read(buf, 0, buf.Length); }
                        catch (IOException)
                        {
                            break;
                        }
                        if (n <= 0) break;
                        if (respBuf.Length + n > MaxResponse + 65536)
                        {
                            SendJson(clientStream, 502, ErrorJson("Resposta do AstralHub grande demais.", "astral_response_too_large"), origin);
                            return;
                        }
                        respBuf.Write(buf, 0, n);
                    }
                }
                else if (respContentLength >= 0)
                {
                    while (respBuf.Length - (headEnd + 4) < respContentLength)
                    {
                        int n;
                        try { n = us.Read(buf, 0, buf.Length); }
                        catch (IOException ex)
                        {
                            SendJson(clientStream, 504, ErrorJson("AstralHub nao respondeu a tempo em 127.0.0.1:" + upstreamPort + ". " + ex.Message, "astral_timeout"), origin);
                            return;
                        }
                        if (n <= 0) break;
                        if (respBuf.Length - (headEnd + 4) + n > respContentLength + 65536)
                        {
                            SendJson(clientStream, 502, ErrorJson("Resposta invalida do AstralHub.", "astral_bad_response"), origin);
                            return;
                        }
                        respBuf.Write(buf, 0, n);
                    }
                }
                else
                {
                    // Sem Content-Length: le ate o upstream fechar.
                    while (true)
                    {
                        int n;
                        try { n = us.Read(buf, 0, buf.Length); }
                        catch (IOException)
                        {
                            break;
                        }
                        if (n <= 0) break;
                        if (respBuf.Length + n > MaxResponse + 65536)
                        {
                            SendJson(clientStream, 502, ErrorJson("Resposta do AstralHub grande demais.", "astral_response_too_large"), origin);
                            return;
                        }
                        respBuf.Write(buf, 0, n);
                    }
                }

                byte[] full = respBuf.ToArray();
                int bodyStart = headEnd + 4;
                int available = full.Length - bodyStart;
                int bodyLen = available;
                if (respContentLength >= 0 && bodyLen > respContentLength) bodyLen = (int)respContentLength;
                if (bodyLen < 0) bodyLen = 0;
                if (bodyLen > MaxResponse)
                {
                    SendJson(clientStream, 502, ErrorJson("Resposta do AstralHub grande demais.", "astral_response_too_large"), origin);
                    return;
                }

                StringBuilder outH = new StringBuilder();
                outH.Append("HTTP/1.1 ").Append(status.ToString(CultureInfo.InvariantCulture)).Append(' ').Append(statusText).Append("\r\n");
                outH.Append("Content-Type: ").Append(ctype).Append("\r\n");
                AppendCors(outH, origin);
                outH.Append("Cache-Control: no-store\r\n");
                if (chunked) outH.Append("Transfer-Encoding: chunked\r\n");
                else if (status != 204 && status != 304) outH.Append("Content-Length: ").Append(bodyLen.ToString(CultureInfo.InvariantCulture)).Append("\r\n");
                outH.Append("Connection: close\r\n\r\n");
                byte[] outHead = Encoding.ASCII.GetBytes(outH.ToString());
                try
                {
                    clientStream.Write(outHead, 0, outHead.Length);
                    if (bodyLen > 0 && status != 204 && status != 304)
                    {
                        clientStream.Write(full, bodyStart, bodyLen);
                    }
                    clientStream.Flush();
                }
                catch { }
            }
            catch (Exception ex)
            {
                try { SendJson(clientStream, 503, ErrorJson("AstralHub offline ou inacessivel em 127.0.0.1:" + upstreamPort + ". " + ex.Message, "astral_offline"), origin); }
                catch { }
            }
            finally
            {
                try { up.Close(); } catch { }
            }
        }

        static int FindHeaderEnd(byte[] data, int length)
        {
            for (int i = 0; i + 3 < length; i++)
            {
                if (data[i] == 13 && data[i + 1] == 10 && data[i + 2] == 13 && data[i + 3] == 10) return i;
            }
            return -1;
        }
    }
}
'@

Add-Type -TypeDefinition $source -ReferencedAssemblies 'System.Web.Extensions' -Language CSharp
[AstralLocalProxy.Server]::Run($port, $upstream, $logPath, $debug)
