/**
 * Shared linear memory layout and CPU state constants for the
 * Win32 PE32 (IA-32) -> WebAssembly transpiler and runtime.
 */

export const WASM_PAGE_SIZE = 65536;
export const INITIAL_WASM_PAGES = 1024; // 64 MiB
export const MAX_WASM_PAGES = 4096;     // 256 MiB

// CPU register & execution state block inside WASM linear memory
export const CPU_STATE_ADDR = 0x00000400;
export const CPU_OFF = {
  EAX: 0x00,
  ECX: 0x04,
  EDX: 0x08,
  EBX: 0x0C,
  ESP: 0x10,
  EBP: 0x14,
  ESI: 0x18,
  EDI: 0x1C,
  EIP: 0x20,
  EFLAGS: 0x24,
  STATUS: 0x28,
  BLOCKS_EXECUTED: 0x2C,
  INSTS_EXECUTED: 0x30,
  EXIT_CODE: 0x34,
  LAST_FAULT_VA: 0x38,
};

// x87 FPU state block inside WASM linear memory
// +0x00..+0x3F: ST[0..7] physical register file (8 x float64)
// +0x40: TOP (0..7)
// +0x44: SW (status word)
// +0x48: CW (control word, default 0x037F)
// +0x4C: TW (tag word)
export const FPU_STATE_ADDR = 0x00000500;
export const FPU_OFF = {
  REGS: 0x00,
  TOP: 0x40,
  SW: 0x44,
  CW: 0x48,
  TW: 0x4C,
};

// x86 EFLAGS bit masks
export const EFLAGS = {
  CF: 0x0001,
  PF: 0x0004,
  AF: 0x0010,
  ZF: 0x0040,
  SF: 0x0080,
  DF: 0x0400,
  OF: 0x0800,
};

// Execution status codes stored in CPU_STATE_ADDR + CPU_OFF.STATUS
export const CPU_STATUS = {
  RUNNING: 0,
  YIELD_FRAME: 1,
  HALTED: 2,
  UNMAPPED_EIP: 3,
  UNIMPLEMENTED_OP: 4,
  CALLBACK_DONE: 5,
};

// Shared state and TLS mirror for zero-crossing in-WASM fast thunks
export const FAST_THUNK_STATE_ADDR = 0x00000600;
export const FAST_THUNK_OFF = {
  LAST_ERROR: 0x00,
  TIME_MS: 0x04,
  TIME_POLLS: 0x08,
};
export const TLS_TABLE_ADDR = 0x00000640;
export const TLS_TABLE_SLOTS = 128;

export const FAST_THUNK_OP = {
  JS: 0,
  STDCALL1_RET0: 1,   // Enter/Leave/Initialize/DeleteCriticalSection
  GET_LAST_ERROR: 2,  // GetLastError
  SET_LAST_ERROR: 3,  // SetLastError
  TLS_GET_VALUE: 4,   // TlsGetValue (idx < 128)
  INTERSECT_RECT: 5,  // IntersectRect
  GET_TIME_MS: 6,     // timeGetTime, GetTickCount (cached for 32 polls, then JS refresh)
};

// Synthetic Win32 TEB/TIB block (used for FS:[0], FS:[4], FS:[8], FS:[0x18])
export const TEB_BASE = 0x00001000;

// Thunk address space for Win32 API imports and COM vtable methods
export const THUNK_BASE = 0x00010000;
export const COM_THUNK_BASE = 0x00014000;
export const THUNK_END = 0x00020000;

// Sentinel return addresses pushed for guest callbacks and entry WinMain
export const CALLBACK_RET_VA = 0x00020000;
export const ENTRY_RET_VA = 0x00020004;

// Static / JIT block directory pool inside WASM memory
export const BLOCK_DIR_ADDR = 0x00030000;
export const BLOCK_DIR_POOL_END = 0x000F0000;

// Guest Win32 stack
export const STACK_BASE = 0x00100000;
export const STACK_INIT_ESP = 0x003FF000;

// Default Win32 image base
export const DEFAULT_IMAGE_BASE = 0x00400000;

// Dedicated block directory pool for precompiled AOT WASM region bundles
// (sits safely between SMAC image end ~0x00A10000 and HEAP_BASE 0x02000000)
export const PRECOMPILED_DIR_ADDR = 0x01000000;
export const PRECOMPILED_DIR_END = 0x01F00000;

// Dynamic guest heap (above SMAC image 0x00400000..0x00A10000)
export const HEAP_BASE = 0x02000000;

// IA-32 general-purpose register names indexed 0..7
export const REG32_NAMES = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];
export const REG16_NAMES = ['ax', 'cx', 'dx', 'bx', 'sp', 'bp', 'si', 'di'];
export const REG8_NAMES = ['al', 'cl', 'dl', 'bl', 'ah', 'ch', 'dh', 'bh'];

// Supported Win32 API catalog used both by PE compatibility analysis and runtime
export const WIN32_API_CATALOG = {
  'KERNEL32.dll': {
    GetModuleHandleA: 'implemented',
    GetCommandLineA: 'implemented',
    GetVersion: 'implemented',
    GetVersionExA: 'implemented',
    GetStartupInfoA: 'implemented',
    GetTickCount: 'implemented',
    QueryPerformanceCounter: 'implemented',
    QueryPerformanceFrequency: 'implemented',
    Sleep: 'implemented',
    VirtualAlloc: 'implemented',
    VirtualFree: 'implemented',
    GetProcessHeap: 'implemented',
    HeapCreate: 'implemented',
    HeapDestroy: 'implemented',
    HeapAlloc: 'implemented',
    HeapReAlloc: 'implemented',
    HeapFree: 'implemented',
    HeapSize: 'implemented',
    GlobalAlloc: 'implemented',
    GlobalLock: 'implemented',
    GlobalUnlock: 'implemented',
    GlobalFree: 'implemented',
    LocalAlloc: 'implemented',
    LocalFree: 'implemented',
    CreateFileA: 'implemented',
    ReadFile: 'implemented',
    WriteFile: 'implemented',
    SetFilePointer: 'implemented',
    GetFileSize: 'implemented',
    SetEndOfFile: 'implemented',
    FlushFileBuffers: 'implemented',
    CloseHandle: 'implemented',
    DeleteFileA: 'implemented',
    MoveFileA: 'implemented',
    CreateDirectoryA: 'implemented',
    CreateFileMappingA: 'implemented',
    MapViewOfFile: 'implemented',
    UnmapViewOfFile: 'implemented',
    GetPrivateProfileIntA: 'implemented',
    GetPrivateProfileStringA: 'implemented',
    WritePrivateProfileStringA: 'implemented',
    ExitProcess: 'implemented',
    TerminateProcess: 'implemented',
    GetCurrentProcess: 'implemented',
    GetCurrentThread: 'implemented',
    GetCurrentThreadId: 'implemented',
    SetThreadPriority: 'stubbed',
    CreateThread: 'stubbed',
    ResumeThread: 'stubbed',
    ExitThread: 'stubbed',
    CreateEventA: 'stubbed',
    SetEvent: 'stubbed',
    ResetEvent: 'stubbed',
    WaitForMultipleObjects: 'stubbed',
    InterlockedExchange: 'implemented',
    InterlockedIncrement: 'implemented',
    InterlockedDecrement: 'implemented',
    GetLastError: 'implemented',
    SetLastError: 'implemented',
    OutputDebugStringA: 'implemented',
    FatalAppExitA: 'implemented',
    lstrlenA: 'implemented',
    lstrcpyA: 'implemented',
    lstrcmpiA: 'implemented',
    GetCurrentDirectoryA: 'implemented',
    SetCurrentDirectoryA: 'implemented',
    GetDriveTypeA: 'implemented',
    GetModuleFileNameA: 'implemented',
    GetModuleFileNameW: 'implemented',
    LoadLibraryA: 'implemented',
    FreeLibrary: 'implemented',
    GetProcAddress: 'implemented',
    TlsAlloc: 'implemented',
    TlsFree: 'implemented',
    TlsGetValue: 'implemented',
    TlsSetValue: 'implemented',
    InitializeCriticalSection: 'implemented',
    EnterCriticalSection: 'implemented',
    LeaveCriticalSection: 'implemented',
    DeleteCriticalSection: 'implemented',
    GetACP: 'implemented',
    GetOEMCP: 'implemented',
    GetCPInfo: 'implemented',
    IsValidCodePage: 'implemented',
    IsValidLocale: 'implemented',
    GetLocaleInfoA: 'implemented',
    GetLocaleInfoW: 'implemented',
    EnumSystemLocalesA: 'stubbed',
    GetUserDefaultLCID: 'implemented',
    GetSystemTime: 'implemented',
    GetTimeZoneInformation: 'implemented',
    IsProcessorFeaturePresent: 'implemented',
    GetStdHandle: 'implemented',
    SetStdHandle: 'implemented',
    GetFileType: 'implemented',
    SetHandleCount: 'implemented',
    IsBadReadPtr: 'implemented',
    IsBadWritePtr: 'implemented',
    IsBadCodePtr: 'implemented',
    SetUnhandledExceptionFilter: 'stubbed',
    UnhandledExceptionFilter: 'stubbed',
    RaiseException: 'stubbed',
    RtlUnwind: 'stubbed',
    SetConsoleCtrlHandler: 'stubbed',
    GetEnvironmentStrings: 'implemented',
    GetEnvironmentStringsW: 'implemented',
    FreeEnvironmentStringsA: 'implemented',
    FreeEnvironmentStringsW: 'implemented',
    GetEnvironmentVariableA: 'implemented',
    SetEnvironmentVariableA: 'implemented',
    GetStringTypeA: 'stubbed',
    GetStringTypeW: 'stubbed',
    LCMapStringA: 'implemented',
    LCMapStringW: 'stubbed',
    CompareStringA: 'implemented',
    CompareStringW: 'implemented',
    MultiByteToWideChar: 'implemented',
    WideCharToMultiByte: 'implemented',
    FindFirstFileA: 'implemented',
    FindNextFileA: 'implemented',
    FindClose: 'implemented',
    WinExec: 'stubbed',
  },
  'USER32.dll': {
    RegisterClassA: 'implemented',
    RegisterClassExA: 'implemented',
    UnregisterClassA: 'implemented',
    CreateWindowExA: 'implemented',
    ShowWindow: 'implemented',
    UpdateWindow: 'implemented',
    DestroyWindow: 'implemented',
    IsWindow: 'implemented',
    IsChild: 'implemented',
    IsZoomed: 'implemented',
    SetParent: 'implemented',
    GetParent: 'implemented',
    EnumThreadWindows: 'stubbed',
    GetWindowLongA: 'implemented',
    SetWindowLongA: 'implemented',
    CallWindowProcA: 'implemented',
    PeekMessageA: 'implemented',
    GetMessageA: 'implemented',
    TranslateMessage: 'implemented',
    DispatchMessageA: 'implemented',
    DefWindowProcA: 'implemented',
    PostQuitMessage: 'implemented',
    PostMessageA: 'implemented',
    PostThreadMessageA: 'implemented',
    SendMessageA: 'implemented',
    BeginPaint: 'implemented',
    EndPaint: 'implemented',
    GetDC: 'implemented',
    ReleaseDC: 'implemented',
    InvalidateRect: 'implemented',
    ValidateRect: 'implemented',
    GetClientRect: 'implemented',
    GetWindowRect: 'implemented',
    SetRect: 'implemented',
    EqualRect: 'implemented',
    IsRectEmpty: 'implemented',
    IntersectRect: 'implemented',
    UnionRect: 'implemented',
    PtInRect: 'implemented',
    SetWindowPos: 'implemented',
    MoveWindow: 'implemented',
    GetSystemMetrics: 'implemented',
    GetCursorPos: 'implemented',
    SetCursorPos: 'implemented',
    ScreenToClient: 'implemented',
    ClientToScreen: 'implemented',
    ReleaseCapture: 'implemented',
    SetCursor: 'implemented',
    ShowCursor: 'implemented',
    DestroyCursor: 'implemented',
    LoadCursorA: 'implemented',
    LoadIconA: 'implemented',
    CreateIconIndirect: 'implemented',
    GetAsyncKeyState: 'implemented',
    GetKeyState: 'implemented',
    MapVirtualKeyA: 'implemented',
    CharUpperA: 'implemented',
    CharLowerA: 'implemented',
    SetTimer: 'implemented',
    KillTimer: 'implemented',
    MessageBoxA: 'implemented',
    MessageBeep: 'stubbed',
    DlgDirListA: 'implemented',
    FillRect: 'implemented',
    AdjustWindowRectEx: 'implemented',
    SetForegroundWindow: 'implemented',
    SetFocus: 'implemented',
    GetFocus: 'implemented',
    GetForegroundWindow: 'implemented',
  },
  'GDI32.dll': {
    CreateDCA: 'implemented',
    CreateCompatibleDC: 'implemented',
    DeleteDC: 'implemented',
    CreateDIBSection: 'implemented',
    SetDIBits: 'implemented',
    SelectObject: 'implemented',
    DeleteObject: 'implemented',
    BitBlt: 'implemented',
    StretchBlt: 'implemented',
    SetStretchBltMode: 'implemented',
    SetDIBColorTable: 'implemented',
    CreatePalette: 'implemented',
    SelectPalette: 'implemented',
    RealizePalette: 'implemented',
    GetPaletteEntries: 'implemented',
    AnimatePalette: 'implemented',
    GetSystemPaletteEntries: 'implemented',
    SetSystemPaletteUse: 'implemented',
    GetStockObject: 'implemented',
    CreateSolidBrush: 'implemented',
    CreatePenIndirect: 'implemented',
    CreateRectRgnIndirect: 'implemented',
    SelectClipRgn: 'implemented',
    MoveToEx: 'implemented',
    LineTo: 'implemented',
    Ellipse: 'implemented',
    Pie: 'implemented',
    SetArcDirection: 'implemented',
    SetTextColor: 'implemented',
    SetBkMode: 'implemented',
    SetTextAlign: 'implemented',
    TextOutA: 'implemented',
    GetTextExtentPoint32A: 'implemented',
    GetTextMetricsA: 'implemented',
    CreateFontA: 'implemented',
    CreateFontIndirectA: 'implemented',
    AddFontResourceA: 'stubbed',
    RemoveFontResourceA: 'stubbed',
    CreateScalableFontResourceA: 'stubbed',
    GdiFlush: 'implemented',
    GetDeviceCaps: 'implemented',
  },
  'DDRAW.dll': {
    DirectDrawCreate: 'implemented',
    DirectDrawCreateEx: 'implemented',
    DirectDrawEnumerateA: 'implemented',
  },
  'WINMM.dll': {
    timeGetTime: 'implemented',
    timeBeginPeriod: 'implemented',
    timeEndPeriod: 'implemented',
    timeSetEvent: 'stubbed',
    timeKillEvent: 'stubbed',
    PlaySoundA: 'stubbed',
    mciSendCommandA: 'stubbed',
    mmioOpenA: 'implemented',
    mmioClose: 'implemented',
    mmioRead: 'implemented',
    mmioSeek: 'implemented',
    mmioDescend: 'stubbed',
    mmioAscend: 'stubbed',
    mmioSetBuffer: 'implemented',
  },
  'MSVFW32.dll': {
    ICOpen: 'stubbed',
    ICSendMessage: 'stubbed',
    ICClose: 'stubbed',
  },
  'comdlg32.dll': {
    GetOpenFileNameA: 'stubbed',
    GetSaveFileNameA: 'stubbed',
  },
  'DSOUND.dll': {
    DirectSoundCreate: 'stubbed',
    '#1': 'stubbed',
  },
  'DPLAYX.dll': {
    DirectPlayCreate: 'stubbed',
    '#1': 'stubbed',
    '#2': 'stubbed',
    '#4': 'stubbed',
  },
  'ADVAPI32.dll': {
    RegOpenKeyExA: 'stubbed',
    RegCreateKeyExA: 'stubbed',
    RegSetValueExA: 'stubbed',
    RegQueryValueExA: 'stubbed',
    RegCloseKey: 'stubbed',
  },
  'SHELL32.dll': {
    ShellExecuteA: 'stubbed',
  },
  'COMCTL32.dll': {
    InitCommonControls: 'stubbed',
  },
};
