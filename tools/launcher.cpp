/*
 * OpenHuman 启动器（替代 .bat）
 *
 * 编译出两个 exe：
 *   启动服务.exe  —— 控制台窗口，前台启动 server.js，Ctrl+C 正常收尾
 *   值守台.exe    —— 无控制台，服务没起就先在后台拉起来，再用 Edge 应用窗口打开面板
 *
 * 与 bat 的差别：自己找 node.exe（同目录 runtime → PATH → 注册表 → 常见安装路径），
 * 路径含空格/中文都不会出问题；窗口标题、Ctrl+C 转发、按钮都在这里处理。
 */
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#define WIN32_LEAN_AND_MEAN

#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <shellapi.h>
#include <string>
#include <vector>
#include <cstdarg>
#include <cstdio>

/* ------------------------------- 小工具 -------------------------------- */

static HANDLE g_con = INVALID_HANDLE_VALUE;

static void con(const wchar_t *s) {
  if (!s) return;
  // 有控制台就用宽字符写；输出被重定向到文件/管道时 WriteConsoleW 会直接失败，
  // 必须自己转 UTF-8 走 WriteFile，否则 `启动服务.exe > out.txt` 会得到一个空文件。
  DWORD mode = 0;
  if (g_con != INVALID_HANDLE_VALUE && GetConsoleMode(g_con, &mode)) {
    DWORD n = 0;
    WriteConsoleW(g_con, s, (DWORD)lstrlenW(s), &n, nullptr);
    return;
  }
  char utf8[8192];
  int n = WideCharToMultiByte(CP_UTF8, 0, s, -1, utf8, sizeof(utf8) - 1, nullptr, nullptr);
  if (n <= 1) return;
  DWORD wrote = 0;
  if (g_con != INVALID_HANDLE_VALUE) WriteFile(g_con, utf8, (DWORD)(n - 1), &wrote, nullptr);
  else fwrite(utf8, 1, (size_t)(n - 1), stdout);
}

static void conf(const wchar_t *fmt, ...) {
  wchar_t buf[2048];
  va_list ap;
  va_start(ap, fmt);
  _vsnwprintf(buf, 2047, fmt, ap);
  va_end(ap);
  buf[2047] = 0;
  con(buf);
}

static bool fileExists(const std::wstring &p) {
  DWORD a = GetFileAttributesW(p.c_str());
  return a != INVALID_FILE_ATTRIBUTES && !(a & FILE_ATTRIBUTE_DIRECTORY);
}

static void appDirRef(std::wstring &out);

/* 排障日志：值守台是无窗口程序，出问题时只能靠这个文件 */
static void dbg(const wchar_t *fmt, ...) {
  wchar_t buf[2048];
  va_list ap;
  va_start(ap, fmt);
  _vsnwprintf(buf, 2047, fmt, ap);
  va_end(ap);
  buf[2047] = 0;

  std::wstring dir;
  appDirRef(dir);
  CreateDirectoryW((dir + L"\\data").c_str(), nullptr);
  HANDLE h = CreateFileW((dir + L"\\data\\launcher.log").c_str(), FILE_APPEND_DATA,
                         FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_ALWAYS,
                         FILE_ATTRIBUTE_NORMAL, nullptr);
  if (h == INVALID_HANDLE_VALUE) return;
  char utf8[4096];
  int n = WideCharToMultiByte(CP_UTF8, 0, buf, -1, utf8, sizeof(utf8) - 1, nullptr, nullptr);
  if (n > 1) {
    utf8[n - 1] = '\n';
    DWORD wrote = 0;
    WriteFile(h, utf8, (DWORD)n, &wrote, nullptr);
  }
  CloseHandle(h);
}

static std::wstring appDir() {
  wchar_t buf[MAX_PATH * 2];
  DWORD n = GetModuleFileNameW(nullptr, buf, MAX_PATH * 2);
  std::wstring p(buf, n);
  size_t i = p.find_last_of(L"\\/");
  return i == std::wstring::npos ? L"." : p.substr(0, i);
}

static void appDirRef(std::wstring &out) { out = appDir(); }

static std::string slurp(const std::wstring &path) {
  HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
                         nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (h == INVALID_HANDLE_VALUE) return std::string();
  LARGE_INTEGER sz{};
  GetFileSizeEx(h, &sz);
  std::string out;
  out.resize((size_t)sz.QuadPart);
  DWORD got = 0;
  if (!out.empty()) ReadFile(h, &out[0], (DWORD)out.size(), &got, nullptr);
  out.resize(got);
  CloseHandle(h);
  return out;
}

/* ------------------------------ node 定位 ------------------------------- */

static std::wstring fromRegistry(HKEY root, const wchar_t *sub) {
  wchar_t buf[MAX_PATH * 2];
  DWORD sz = sizeof(buf);
  if (RegGetValueW(root, sub, L"InstallPath", RRF_RT_REG_SZ, nullptr, buf, &sz) != ERROR_SUCCESS)
    return L"";
  std::wstring p = buf;
  if (p.empty()) return L"";
  if (p.back() != L'\\' && p.back() != L'/') p += L'\\';
  p += L"node.exe";
  return fileExists(p) ? p : L"";
}

static std::wstring envPath(const wchar_t *name) {
  wchar_t buf[MAX_PATH * 2];
  DWORD n = GetEnvironmentVariableW(name, buf, MAX_PATH * 2);
  if (n == 0 || n >= MAX_PATH * 2) return L"";
  return buf;
}

static std::wstring findNode() {
  const std::wstring dir = appDir();

  // 1) 便携优先：与启动器同目录的 runtime\node.exe
  for (const wchar_t *rel : {L"\\runtime\\node.exe", L"\\node\\node.exe"}) {
    std::wstring p = dir + rel;
    if (fileExists(p)) return p;
  }

  // 2) PATH
  wchar_t found[MAX_PATH * 2];
  DWORD r = SearchPathW(nullptr, L"node.exe", nullptr, MAX_PATH * 2, found, nullptr);
  if (r > 0 && r < MAX_PATH * 2 && fileExists(found)) return found;

  // 3) 注册表安装路径
  for (HKEY root : {HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER}) {
    for (const wchar_t *sub : {L"SOFTWARE\\Node.js", L"SOFTWARE\\WOW6432Node\\Node.js"}) {
      std::wstring p = fromRegistry(root, sub);
      if (!p.empty()) return p;
    }
  }

  // 4) 常见位置
  std::vector<std::wstring> cands;
  const std::wstring pf = envPath(L"ProgramFiles");
  const std::wstring pf86 = envPath(L"ProgramFiles(x86)");
  const std::wstring local = envPath(L"LOCALAPPDATA");
  if (!pf.empty()) cands.push_back(pf + L"\\nodejs\\node.exe");
  if (!pf86.empty()) cands.push_back(pf86 + L"\\nodejs\\node.exe");
  if (!local.empty()) cands.push_back(local + L"\\Programs\\nodejs\\node.exe");
  cands.push_back(L"K:\\nodejs\\node.exe");
  cands.push_back(L"D:\\nodejs\\node.exe");
  cands.push_back(L"K:\\Program Files\\nodejs\\node.exe");
  for (const auto &p : cands)
    if (fileExists(p)) return p;

  return L"";
}

/* ------------------------------- 网络探测 ------------------------------- */

static bool g_netReady = false;

static void netInit() {
  if (g_netReady) return;
  WSADATA w;
  if (WSAStartup(MAKEWORD(2, 2), &w) == 0) g_netReady = true;
  dbg(L"[net] WSAStartup ok=%d", (int)g_netReady);
}

static bool portOpen(int port) {
  SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (s == INVALID_SOCKET) return false;  sockaddr_in a{};
  a.sin_family = AF_INET;
  a.sin_port = htons((u_short)port);
  inet_pton(AF_INET, "127.0.0.1", &a.sin_addr);

  u_long nb = 1;
  ioctlsocket(s, FIONBIO, &nb);
  connect(s, (sockaddr *)&a, sizeof(a));

  fd_set wf, ef;
  FD_ZERO(&wf);
  FD_ZERO(&ef);
  FD_SET(s, &wf);
  FD_SET(s, &ef);
  timeval tv{0, 300000};
  int rc = select(0, nullptr, &wf, &ef, &tv);
  bool ok = false;
  if (rc > 0 && FD_ISSET(s, &wf)) {
    int err = 0;
    int len = sizeof(err);
    getsockopt(s, SOL_SOCKET, SO_ERROR, (char *)&err, &len);
    ok = (err == 0);
  }
  closesocket(s);
  return ok;
}

/* ------------------------------ 配置读取 -------------------------------- */

/** 截出 JSON 里某个顶层键对应的对象（含花括号），避免"第一个 token"这种误匹配 */
static std::string jsonSection(const std::string &s, const char *key) {
  if (s.empty()) return std::string();
  size_t k = s.find(std::string("\"") + key + "\"");
  if (k == std::string::npos) return std::string();
  size_t brace = s.find('{', k);
  if (brace == std::string::npos) return std::string();
  int depth = 0;
  for (size_t i = brace; i < s.size(); i++) {
    if (s[i] == '{') depth++;
    else if (s[i] == '}') {
      if (--depth == 0) return s.substr(brace, i - brace + 1);
    }
  }
  return std::string();
}

static int cfgPort() {
  // 只看 server 段：im / chat 里也可能出现 "port"
  std::string s = jsonSection(slurp(appDir() + L"\\data\\config.json"), "server");
  size_t k = s.find("\"port\"");
  if (k == std::string::npos) return 11434;
  size_t c = s.find(':', k);
  if (c == std::string::npos) return 11434;
  int v = 0;
  bool any = false;
  for (size_t i = c + 1; i < s.size(); i++) {
    char ch = s[i];
    if (ch >= '0' && ch <= '9') {
      v = v * 10 + (ch - '0');
      any = true;
    } else if (any) {
      break;
    } else if (ch != ' ' && ch != '\t' && ch != '\r' && ch != '\n') {
      return 11434;
    }
  }
  return (any && v > 0 && v < 65536) ? v : 11434;
}

static std::wstring cfgToken() {
  // 只看 panel 段：im.telegram.token / im.onebot.token 也在同一个文件里，
  // 取"第一个 token"迟早会拿错，面板就会带着错误的令牌打开
  std::string s = jsonSection(slurp(appDir() + L"\\data\\config.json"), "panel");
  size_t k = s.find("\"token\"");
  if (k == std::string::npos) return L"";
  size_t c = s.find(':', k);
  if (c == std::string::npos) return L"";
  size_t q1 = s.find('"', c);
  if (q1 == std::string::npos) return L"";
  size_t q2 = s.find('"', q1 + 1);
  if (q2 == std::string::npos) return L"";
  std::string raw = s.substr(q1 + 1, q2 - q1 - 1);
  if (raw.empty()) return L"";
  int n = MultiByteToWideChar(CP_UTF8, 0, raw.c_str(), (int)raw.size(), nullptr, 0);
  if (n <= 0) return L"";
  std::wstring out((size_t)n, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, raw.c_str(), (int)raw.size(), &out[0], n);
  return out;
}

/* ------------------------------ 启动子进程 ------------------------------ */

static bool spawnServer(bool hidden, std::wstring &err, PROCESS_INFORMATION &pi) {
  std::wstring node = findNode();
  if (node.empty()) {
    err =
        L"找不到 node.exe。\n\n"
        L"OpenHuman 需要 Node.js 22 或更高版本：\n"
        L"  https://nodejs.org/zh-cn/download\n\n"
        L"装好后重新双击本程序即可；也可以把 node.exe 放到本目录的 runtime\\ 下（便携）。";
    return false;
  }

  std::wstring cmd = L"\"" + node + L"\" --experimental-sqlite --no-warnings server.js";
  std::vector<wchar_t> cmdBuf(cmd.begin(), cmd.end());
  cmdBuf.push_back(0);

  STARTUPINFOW si{};
  si.cb = sizeof(si);

  HANDLE logFile = INVALID_HANDLE_VALUE;
  if (hidden) {
    CreateDirectoryW((appDir() + L"\\data").c_str(), nullptr);
    SECURITY_ATTRIBUTES sa{sizeof(sa), nullptr, TRUE};
    logFile = CreateFileW((appDir() + L"\\data\\server.log").c_str(), FILE_APPEND_DATA,
                          FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_ALWAYS,
                          FILE_ATTRIBUTE_NORMAL, nullptr);
    if (logFile != INVALID_HANDLE_VALUE) {
      si.dwFlags |= STARTF_USESTDHANDLES;
      si.hStdOutput = logFile;
      si.hStdError = logFile;
      si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    }
  }

  DWORD flags = hidden ? CREATE_NO_WINDOW : CREATE_NEW_PROCESS_GROUP;
  BOOL ok = CreateProcessW(node.c_str(), cmdBuf.data(), nullptr, nullptr, TRUE, flags,
                           nullptr, appDir().c_str(), &si, &pi);
  if (logFile != INVALID_HANDLE_VALUE) CloseHandle(logFile);

  if (!ok) {
    DWORD e = GetLastError();
    wchar_t msg[512];
    _snwprintf(msg, 511, L"启动 node 失败（错误码 %lu）。\n\n命令：%ls\n目录：%ls", e,
               cmd.c_str(), appDir().c_str());
    err = msg;
    return false;
  }
  return true;
}

static void openPanel(int port, const std::wstring &token) {
  wchar_t url[512];
  if (token.empty())
    _snwprintf(url, 511, L"http://127.0.0.1:%d/panel/", port);
  else
    _snwprintf(url, 511, L"http://127.0.0.1:%d/panel/?t=%ls", port, token.c_str());
  dbg(L"[openPanel] url=%ls", url);

  // 优先用 Edge 的应用窗口（无地址栏，像桌面程序）
  wchar_t edge[MAX_PATH * 2];
  DWORD sz = sizeof(edge);
  std::wstring edgePath;
  for (HKEY root : {HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER}) {
    sz = sizeof(edge);
    if (RegGetValueW(root, L"SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe",
                     nullptr, RRF_RT_REG_SZ, nullptr, edge, &sz) == ERROR_SUCCESS) {
      edgePath = edge;
      break;
    }
  }
  if (edgePath.empty()) {
    for (const wchar_t *p : {L"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
                             L"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"}) {
      if (fileExists(p)) {
        edgePath = p;
        break;
      }
    }
  }

  if (!edgePath.empty()) {
    std::wstring cmd = L"\"" + edgePath + L"\" --app=\"" + url +
                       L"\" --window-size=1460,940 --no-first-run --disable-features=msEdgeSidebarV2";
    std::vector<wchar_t> buf(cmd.begin(), cmd.end());
    buf.push_back(0);
    STARTUPINFOW si{};
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi{};
    if (CreateProcessW(edgePath.c_str(), buf.data(), nullptr, nullptr, FALSE, 0, nullptr,
                       nullptr, &si, &pi)) {
      dbg(L"[openPanel] edge started pid=%lu", pi.dwProcessId);
      CloseHandle(pi.hThread);
      CloseHandle(pi.hProcess);
      return;
    }
    dbg(L"[openPanel] edge CreateProcess failed err=%lu", GetLastError());
  } else {
    dbg(L"[openPanel] edge not found, fallback to ShellExecute");
  }

  ShellExecuteW(nullptr, L"open", url, nullptr, nullptr, SW_SHOWNORMAL);
}

/* ------------------------------- 服务模式 ------------------------------- */

#ifndef MODE_PANEL

static HANDLE g_child = nullptr;

static BOOL WINAPI onCtrl(DWORD type) {
  if (type == CTRL_C_EVENT || type == CTRL_BREAK_EVENT || type == CTRL_CLOSE_EVENT) {
    con(L"\n正在停止 OpenHuman…\n");
    if (g_child) {
      // 子进程在独立进程组里，Ctrl+C 不会自动传给它，这里定向发 CTRL_BREAK
      GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, GetProcessId(g_child));
      WaitForSingleObject(g_child, 4000);
      TerminateProcess(g_child, 0);
    }
    return TRUE;
  }
  return FALSE;
}

int wmain(int argc, wchar_t **argv) {
  (void)argc;
  (void)argv;
  g_con = GetStdHandle(STD_OUTPUT_HANDLE);
  SetConsoleOutputCP(CP_UTF8);
  SetConsoleCP(CP_UTF8);
  SetConsoleTitleW(L"OpenHuman 服务");

  netInit();

  const int port = cfgPort();
  if (portOpen(port)) {
    conf(L"端口 %d 已经有服务在监听。\n", port);
    con(L"\nOpenHuman 应该已经在运行了，直接打开值守台即可。\n\n");
    std::wstring panelExe = appDir() + L"\\值守台.exe";
    if (fileExists(panelExe)) {
      con(L"正在打开值守台…\n");
      ShellExecuteW(nullptr, L"open", panelExe.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
    } else {
      openPanel(port, cfgToken());
    }
    Sleep(1500);
    return 0;
  }

  PROCESS_INFORMATION pi{};
  std::wstring err;
  if (!spawnServer(false, err, pi)) {
    con(L"\n");
    con(err.c_str());
    con(L"\n\n按任意键退出…");
    _getwch();
    return 1;
  }

  g_child = pi.hProcess;
  CloseHandle(pi.hThread);
  SetConsoleCtrlHandler(onCtrl, TRUE);

  DWORD code = 0;
  WaitForSingleObject(pi.hProcess, INFINITE);
  GetExitCodeProcess(pi.hProcess, &code);
  CloseHandle(pi.hProcess);
  g_child = nullptr;

  if (code != 0) {
    conf(L"\n服务异常退出（代码 %lu）。\n\n按任意键关闭窗口…", code);
    _getwch();
  }
  return (int)code;
}

#else /* -------------------------- 值守台模式 -------------------------- */

int WINAPI wWinMain(HINSTANCE, HINSTANCE, LPWSTR, int) {
  netInit();

  int port = cfgPort();
  bool started = false;
  dbg(L"[panel] start port=%d node=%ls", port, findNode().c_str());

  if (!portOpen(port)) {
    PROCESS_INFORMATION pi{};
    std::wstring err;
    if (!spawnServer(true, err, pi)) {
      dbg(L"[panel] spawn failed");
      MessageBoxW(nullptr, err.c_str(), L"OpenHuman 值守台", MB_ICONERROR | MB_OK);
      return 1;
    }
    dbg(L"[panel] spawned server pid=%lu", pi.dwProcessId);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    started = true;

    // 等端口就绪（最多 12 秒）
    for (int i = 0; i < 240; i++) {
      if (portOpen(port)) break;
      Sleep(50);
    }
    if (!portOpen(port)) {
      MessageBoxW(nullptr,
                  L"服务启动超时，面板没能打开。\n\n"
                  L"请先双击「启动服务.exe」看具体报错，日志在 data\\server.log。",
                  L"OpenHuman 值守台", MB_ICONWARNING | MB_OK);
      return 1;
    }
    port = cfgPort(); // 首次启动后端口可能是新写入的
  }
  (void)started;

  openPanel(port, cfgToken());
  return 0;
}

#endif
