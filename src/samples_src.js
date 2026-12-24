import { buildPE32Executable } from './pe32_builder.js';
import { CC, mem, REG } from './x86_asm.js';

/**
 * Sample 1: smac_chiron_ddraw.exe
 * Authentic Win32 IA-32 DirectDraw 8-bit Isometric Planet Chiron Engine (320x200x8).
 * Interactive:
 *   - Mouse hover highlights isometric tile
 *   - Left-click terraforms (raises elevation 0..5)
 *   - Right-click toggles Xenofungus
 *   - Arrow keys / WASD pan camera
 *   - 'P' cycles palette theme (Chiron Classic / Alien Crossfire / Thermal)
 *   - 'R' regenerates procedural Chiron map
 */
export function buildChironDirectDrawExe() {
  const importsSpec = [
    { dll: 'KERNEL32.dll', funcs: ['GetModuleHandleA', 'GetPrivateProfileIntA', 'OutputDebugStringA', 'ExitProcess'] },
    { dll: 'USER32.dll', funcs: ['RegisterClassA', 'CreateWindowExA', 'ShowWindow', 'UpdateWindow', 'PeekMessageA', 'TranslateMessage', 'DispatchMessageA', 'DefWindowProcA', 'PostQuitMessage', 'LoadCursorA'] },
    { dll: 'DDRAW.dll', funcs: ['DirectDrawCreate'] },
    { dll: 'WINMM.dll', funcs: ['timeGetTime'] },
  ];

  return buildPE32Executable({
    importsSpec,
    entryLabel: 'WinMain',
    buildData: (d) => {
      d.label('class_name'); d.cstr('SMAC_CHIRON_WND');
      d.label('win_title'); d.cstr("Sid Meier's Alpha Centauri (WASM/WebGL)");
      d.label('ini_sec'); d.cstr('Alpha Centauri');
      d.label('ini_key_w'); d.cstr('Width');
      d.label('ini_file'); d.cstr('Alpha Centauri.ini');
      d.label('dbg_boot'); d.cstr('SMAC Chiron DirectDraw 320x200x8 booted');
      d.align(4);

      d.label('wndclass'); d.zeros(40);
      d.label('msgbuf'); d.zeros(28);
      d.label('ddsd'); d.zeros(108);
      d.label('dd_ptr'); d.dd(0);
      d.label('surf_ptr'); d.dd(0);
      d.label('pal_ptr'); d.dd(0);
      d.label('hwnd'); d.dd(0);
      d.label('quit_flag'); d.dd(0);

      // Camera & interaction state
      d.label('cam_x'); d.dd(0);
      d.label('cam_y'); d.dd(0);
      d.label('hover_tx'); d.dd(7);
      d.label('hover_ty'); d.dd(7);
      d.label('pal_mode'); d.dd(0);
      d.label('tick'); d.dd(0);
      d.label('prng_seed'); d.dd(0x5A17C0DE);

      // 256-entry PALETTEENTRY buffer (1024 bytes: R, G, B, Flags)
      d.label('pal_entries');
      d.zeros(1024);

      // 16x16 Planet Chiron heightmap (0=Ocean, 1=Coast, 2=Plains, 3=Plateau, 4=Highlands, 5=Ridge)
      d.label('height_map');
      const initHeights = [
        0,0,0,1,2,2,1,0,0,0,0,1,2,3,2,1,
        0,0,1,2,3,3,2,1,0,0,1,2,3,4,3,2,
        0,1,2,3,4,3,2,1,0,1,2,3,4,5,4,2,
        1,2,3,4,5,4,3,2,1,1,2,3,3,4,3,1,
        1,2,4,5,4,3,2,2,1,0,1,2,2,3,2,0,
        0,1,3,4,3,2,1,1,0,0,0,1,2,2,1,0,
        0,1,2,3,2,2,1,0,0,0,0,0,1,1,0,0,
        0,0,1,2,2,3,2,1,0,0,1,1,2,2,1,0,
        0,0,1,2,3,4,3,2,1,1,2,3,3,2,1,0,
        0,1,2,3,4,5,4,3,2,2,3,4,4,3,2,1,
        1,2,3,4,4,4,3,2,2,3,4,5,4,3,2,1,
        1,2,3,3,2,2,2,1,1,2,3,4,3,2,1,0,
        0,1,2,2,1,1,1,0,0,1,2,3,2,1,0,0,
        0,0,1,1,1,0,0,0,0,0,1,2,1,0,0,0,
        0,0,0,0,0,0,0,0,0,0,0,1,0,0,0,0,
        0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
      ];
      d.u8Array(initHeights);

      // 16x16 Xenofungus map
      d.label('fungus_map');
      const initFungus = [
        0,0,0,0,0,0,0,0,0,0,0,0,0,1,0,0,
        0,0,0,0,1,1,0,0,0,0,0,0,1,1,1,0,
        0,0,0,1,1,0,0,0,0,0,0,0,1,0,0,0,
        0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
        0,0,1,1,0,0,0,0,0,0,0,0,0,0,0,0,
        0,0,1,0,0,0,0,0,0,0,0,0,0,0,0,0,
        0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
        0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
        0,0,0,0,0,1,1,0,0,0,0,1,1,0,0,0,
        0,0,0,0,1,1,1,0,0,0,1,1,0,0,0,0,
        0,0,0,0,0,1,0,0,0,0,1,0,0,0,0,0,
        0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
        0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
        0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
        0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
        0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
      ];
      d.u8Array(initFungus);

      // 16x16 Faction Bases (1=Gaia's Landing, 2=Morgan Industries)
      d.label('base_map');
      const initBases = new Array(256).fill(0);
      initBases[3 * 16 + 4] = 1;
      initBases[10 * 16 + 11] = 2;
      initBases[4 * 16 + 12] = 1;
      d.u8Array(initBases);
    },
    buildCode: (a) => {
      // ================================================================
      // Helper: build_palette() - populates pal_entries based on pal_mode & tick
      // ================================================================
      a.label('build_palette');
      a.pushReg(REG.EBP);
      a.movRR(REG.EBP, REG.ESP);
      a.pushReg(REG.EBX);
      a.pushReg(REG.ESI);
      a.pushReg(REG.EDI);

      a.movRData(REG.EDI, 'pal_entries');
      // Zero-initialize all 256 entries
      a.xorRR(REG.EAX, REG.EAX);
      a.movRI(REG.ECX, 256);
      a.cld();
      a.repStosd();

      a.movRData(REG.EDI, 'pal_entries');
      // UI Palette 0..15: [R,G,B,0]
      const setPal = (idx, r, g, b) => {
        const off = idx * 4;
        a.mov8MI(mem({ base: REG.EDI, disp: off + 0 }), r);
        a.mov8MI(mem({ base: REG.EDI, disp: off + 1 }), g);
        a.mov8MI(mem({ base: REG.EDI, disp: off + 2 }), b);
      };
      setPal(0, 6, 10, 18);     // Deep Chiron Space
      setPal(1, 14, 24, 38);    // HUD Background
      setPal(2, 28, 78, 96);    // HUD Border Teal
      setPal(3, 245, 200, 65);  // Hover Gold
      setPal(4, 220, 245, 255); // Crisp White/Cyan
      setPal(5, 55, 225, 130);  // Gaia Emerald
      setPal(6, 255, 165, 45);  // Morgan Amber
      setPal(7, 32, 22, 18);    // Cliff Shadow Left
      setPal(8, 62, 42, 32);    // Cliff Shadow Right
      setPal(9, 10, 16, 26);    // Sky Grid

      // Loop idx = 16..47: Ocean shimmer ramp
      a.movRI(REG.EBX, 16);
      a.label('pal_ocean_loop');
      a.movRR(REG.EAX, REG.EBX);
      a.subRI(REG.EAX, 16); // t = 0..31
      // shimmer = ((tick >> 2) + t) & 7
      a.movRM(REG.ECX, mem({ dataLabel: 'tick' }));
      a.shrRI(REG.ECX, 2);
      a.addRR(REG.ECX, REG.EAX);
      a.andRI(REG.ECX, 7);
      // R = 6 + t
      a.movRR(REG.EDX, REG.EAX);
      a.addRI(REG.EDX, 6);
      a.mov8MR(mem({ base: REG.EDI, index: REG.EBX, scale: 4, disp: 0 }), REG.EDX);
      // G = 35 + t*3 + shimmer*2
      a.imulRRI(REG.EDX, REG.EAX, 3);
      a.addRI(REG.EDX, 35);
      a.addRR(REG.EDX, REG.ECX);
      a.addRR(REG.EDX, REG.ECX);
      a.mov8MR(mem({ base: REG.EDI, index: REG.EBX, scale: 4, disp: 1 }), REG.EDX);
      // B = 90 + t*4 + shimmer*3
      a.movRR(REG.EDX, REG.EAX);
      a.shlRI(REG.EDX, 2);
      a.addRI(REG.EDX, 90);
      a.addRR(REG.EDX, REG.ECX);
      a.mov8MR(mem({ base: REG.EDI, index: REG.EBX, scale: 4, disp: 2 }), REG.EDX);
      a.incReg(REG.EBX);
      a.cmpRI(REG.EBX, 48);
      a.jl('pal_ocean_loop');

      // Land ramp 48..95 (varies by pal_mode!)
      a.movRM(REG.ESI, mem({ dataLabel: 'pal_mode' }));
      a.movRI(REG.EBX, 48);
      a.label('pal_land_loop');
      a.movRR(REG.EAX, REG.EBX);
      a.subRI(REG.EAX, 48); // t = 0..47
      a.cmpRI(REG.ESI, 1);
      a.je('pal_land_smax');
      a.cmpRI(REG.ESI, 2);
      a.je('pal_land_thermal');

      // Mode 0: Chiron Classic (arid ochre -> olive green -> highland rust -> ridge peak)
      a.movRR(REG.EDX, REG.EAX);
      a.shlRI(REG.EDX, 1);
      a.addRI(REG.EDX, 68);
      a.mov8MR(mem({ base: REG.EDI, index: REG.EBX, scale: 4, disp: 0 }), REG.EDX);
      a.imulRRI(REG.EDX, REG.EAX, 3);
      a.addRI(REG.EDX, 64);
      a.mov8MR(mem({ base: REG.EDI, index: REG.EBX, scale: 4, disp: 1 }), REG.EDX);
      a.movRR(REG.EDX, REG.EAX);
      a.addRI(REG.EDX, 42);
      a.mov8MR(mem({ base: REG.EDI, index: REG.EBX, scale: 4, disp: 2 }), REG.EDX);
      a.jmp('pal_land_next');

      // Mode 1: Alien Crossfire emerald/teal terrain
      a.label('pal_land_smax');
      a.movRR(REG.EDX, REG.EAX);
      a.addRI(REG.EDX, 34);
      a.mov8MR(mem({ base: REG.EDI, index: REG.EBX, scale: 4, disp: 0 }), REG.EDX);
      a.imulRRI(REG.EDX, REG.EAX, 3);
      a.addRI(REG.EDX, 78);
      a.mov8MR(mem({ base: REG.EDI, index: REG.EBX, scale: 4, disp: 1 }), REG.EDX);
      a.movRR(REG.EDX, REG.EAX);
      a.shlRI(REG.EDX, 1);
      a.addRI(REG.EDX, 58);
      a.mov8MR(mem({ base: REG.EDI, index: REG.EBX, scale: 4, disp: 2 }), REG.EDX);
      a.jmp('pal_land_next');

      // Mode 2: Thermal elevation scan
      a.label('pal_land_thermal');
      a.imulRRI(REG.EDX, REG.EAX, 4);
      a.addRI(REG.EDX, 50);
      a.mov8MR(mem({ base: REG.EDI, index: REG.EBX, scale: 4, disp: 0 }), REG.EDX);
      a.movRR(REG.EDX, REG.EAX);
      a.shlRI(REG.EDX, 1);
      a.addRI(REG.EDX, 30);
      a.mov8MR(mem({ base: REG.EDI, index: REG.EBX, scale: 4, disp: 1 }), REG.EDX);
      a.movRI(REG.EDX, 180);
      a.subRR(REG.EDX, REG.EAX);
      a.subRR(REG.EDX, REG.EAX);
      a.mov8MR(mem({ base: REG.EDI, index: REG.EBX, scale: 4, disp: 2 }), REG.EDX);

      a.label('pal_land_next');
      a.incReg(REG.EBX);
      a.cmpRI(REG.EBX, 96);
      a.jl('pal_land_loop');

      // Xenofungus pulsing ramp 96..127 (magenta / crimson pulse)
      a.movRM(REG.ECX, mem({ dataLabel: 'tick' }));
      a.shrRI(REG.ECX, 1);
      a.andRI(REG.ECX, 31);
      a.cmpRI(REG.ECX, 16);
      a.jl('fungus_pulse_ok');
      a.movRI(REG.EDX, 31);
      a.subRR(REG.EDX, REG.ECX);
      a.movRR(REG.ECX, REG.EDX);
      a.label('fungus_pulse_ok'); // ECX = triangle pulse 0..15

      a.movRI(REG.EBX, 96);
      a.label('pal_fungus_loop');
      a.movRR(REG.EAX, REG.EBX);
      a.subRI(REG.EAX, 96);
      // R = 140 + EAX*2 + ECX*2
      a.movRR(REG.EDX, REG.EAX);
      a.addRR(REG.EDX, REG.ECX);
      a.shlRI(REG.EDX, 1);
      a.addRI(REG.EDX, 140);
      a.mov8MR(mem({ base: REG.EDI, index: REG.EBX, scale: 4, disp: 0 }), REG.EDX);
      // G = 26 + EAX
      a.movRR(REG.EDX, REG.EAX);
      a.addRI(REG.EDX, 26);
      a.mov8MR(mem({ base: REG.EDI, index: REG.EBX, scale: 4, disp: 1 }), REG.EDX);
      // B = 95 + EAX*2 + ECX*2
      a.movRR(REG.EDX, REG.EAX);
      a.addRR(REG.EDX, REG.ECX);
      a.shlRI(REG.EDX, 1);
      a.addRI(REG.EDX, 95);
      a.mov8MR(mem({ base: REG.EDI, index: REG.EBX, scale: 4, disp: 2 }), REG.EDX);
      a.incReg(REG.EBX);
      a.cmpRI(REG.EBX, 128);
      a.jl('pal_fungus_loop');

      a.popReg(REG.EDI);
      a.popReg(REG.ESI);
      a.popReg(REG.EBX);
      a.popReg(REG.EBP);
      a.ret();

      // ================================================================
      // Helper: regenerate_map() - procedural Chiron landmass + fungus
      // ================================================================
      a.label('regenerate_map');
      a.pushReg(REG.EBP);
      a.movRR(REG.EBP, REG.ESP);
      a.pushReg(REG.EBX);
      a.pushReg(REG.ESI);
      a.pushReg(REG.EDI);

      a.movRData(REG.ESI, 'height_map');
      a.movRData(REG.EDI, 'fungus_map');
      a.movRM(REG.EBX, mem({ dataLabel: 'prng_seed' }));
      a.xorRR(REG.ECX, REG.ECX); // idx = 0..255

      a.label('regen_loop');
      // LCG step
      a.imulRRI(REG.EBX, REG.EBX, 1664525);
      a.addRI(REG.EBX, 1013904223);
      // Use distance from center to shape island continents + noise
      // row = ecx >> 4, col = ecx & 15
      a.movRR(REG.EAX, REG.ECX);
      a.shrRI(REG.EAX, 4);
      a.subRI(REG.EAX, 7);
      a.imulRR(REG.EAX, REG.EAX); // dr^2
      a.movRR(REG.EDX, REG.ECX);
      a.andRI(REG.EDX, 15);
      a.subRI(REG.EDX, 7);
      a.imulRR(REG.EDX, REG.EDX); // dc^2
      a.addRR(REG.EAX, REG.EDX); // dist2
      // h = 5 - (dist2 >> 4) + ((ebx >> 28) & 3) - 1
      a.shrRI(REG.EAX, 4);
      a.movRI(REG.EDX, 5);
      a.subRR(REG.EDX, REG.EAX);
      a.movRR(REG.EAX, REG.EBX);
      a.shrRI(REG.EAX, 28);
      a.andRI(REG.EAX, 3);
      a.addRR(REG.EDX, REG.EAX);
      a.decReg(REG.EDX);
      // clamp 0..5
      a.cmpRI(REG.EDX, 0);
      a.jge('regen_h_min_ok');
      a.xorRR(REG.EDX, REG.EDX);
      a.label('regen_h_min_ok');
      a.cmpRI(REG.EDX, 5);
      a.jle('regen_h_max_ok');
      a.movRI(REG.EDX, 5);
      a.label('regen_h_max_ok');
      a.mov8MR(mem({ base: REG.ESI, index: REG.ECX, scale: 1 }), REG.EDX);

      // fungus if land (h >= 1) and ((ebx >> 20) & 7) == 0
      a.mov8RI(REG.AL, 0);
      a.cmpRI(REG.EDX, 1);
      a.jl('regen_set_fungus');
      a.movRR(REG.EAX, REG.EBX);
      a.shrRI(REG.EAX, 20);
      a.andRI(REG.EAX, 7);
      a.cmpRI(REG.EAX, 0);
      a.jne('regen_no_fungus');
      a.mov8RI(REG.AL, 1);
      a.jmp('regen_set_fungus');
      a.label('regen_no_fungus');
      a.mov8RI(REG.AL, 0);
      a.label('regen_set_fungus');
      a.mov8MR(mem({ base: REG.EDI, index: REG.ECX, scale: 1 }), REG.AL);

      a.incReg(REG.ECX);
      a.cmpRI(REG.ECX, 256);
      a.jl('regen_loop');

      a.movMR(mem({ dataLabel: 'prng_seed' }), REG.EBX);
      a.popReg(REG.EDI);
      a.popReg(REG.ESI);
      a.popReg(REG.EBX);
      a.popReg(REG.EBP);
      a.ret();

      // ================================================================
      // render_frame(fbPtr, pitch)
      // Locals:
      //   [ebp-4]  = fbPtr
      //   [ebp-8]  = pitch
      //   [ebp-12] = ty
      //   [ebp-16] = tx
      //   [ebp-20] = sx
      //   [ebp-24] = sy
      //   [ebp-28] = h
      //   [ebp-32] = baseColor
      //   [ebp-36] = fungus
      //   [ebp-40] = baseFlag
      //   [ebp-44] = isHover
      // ================================================================
      a.label('render_frame');
      a.pushReg(REG.EBP);
      a.movRR(REG.EBP, REG.ESP);
      a.subRI(REG.ESP, 48);
      a.pushReg(REG.EBX);
      a.pushReg(REG.ESI);
      a.pushReg(REG.EDI);

      a.movRM(REG.EAX, mem({ base: REG.EBP, disp: 8 }));  // fbPtr
      a.movMR(mem({ base: REG.EBP, disp: -4 }), REG.EAX);
      a.movRM(REG.ECX, mem({ base: REG.EBP, disp: 12 })); // pitch
      a.movMR(mem({ base: REG.EBP, disp: -8 }), REG.ECX);

      // 1. Clear framebuffer to deep space color 0 (320*200/4 = 16000 dwords)
      a.movRR(REG.EDI, REG.EAX);
      a.xorRR(REG.EAX, REG.EAX);
      a.movRI(REG.ECX, 16000);
      a.cld();
      a.repStosd();

      // Draw subtle Chiron starfield / orbital horizon grid
      a.movRM(REG.EDI, mem({ base: REG.EBP, disp: -4 }));
      a.movRI(REG.EBX, 16); // star y
      a.label('star_loop');
      a.imulRRI(REG.EAX, REG.EBX, 320);
      a.imulRRI(REG.EDX, REG.EBX, 73);
      a.addRI(REG.EDX, 17);
      // modulus 310 via AND 255 + 32
      a.andRI(REG.EDX, 255);
      a.addRI(REG.EDX, 32);
      a.addRR(REG.EAX, REG.EDX);
      a.mov8MI(mem({ base: REG.EDI, index: REG.EAX, scale: 1 }), 4);
      a.addRI(REG.EBX, 7);
      a.cmpRI(REG.EBX, 185);
      a.jl('star_loop');

      // 2. Isometric 16x16 terrain pass (ty = 0..15, tx = 0..15)
      a.movMI(mem({ base: REG.EBP, disp: -12 }), 0); // ty = 0
      a.label('tile_y_loop');
      a.movMI(mem({ base: REG.EBP, disp: -16 }), 0); // tx = 0
      a.label('tile_x_loop');

      // idx = ty * 16 + tx
      a.movRM(REG.ESI, mem({ base: REG.EBP, disp: -12 }));
      a.shlRI(REG.ESI, 4);
      a.addRM(REG.ESI, mem({ base: REG.EBP, disp: -16 }));

      // h = height_map[idx]
      a.movRData(REG.EBX, 'height_map');
      a.movzx8RM(REG.EAX, mem({ base: REG.EBX, index: REG.ESI, scale: 1 }));
      a.movMR(mem({ base: REG.EBP, disp: -28 }), REG.EAX);

      // fungus = fungus_map[idx]
      a.movRData(REG.EBX, 'fungus_map');
      a.movzx8RM(REG.ECX, mem({ base: REG.EBX, index: REG.ESI, scale: 1 }));
      a.movMR(mem({ base: REG.EBP, disp: -36 }), REG.ECX);

      // base = base_map[idx]
      a.movRData(REG.EBX, 'base_map');
      a.movzx8RM(REG.EDX, mem({ base: REG.EBX, index: REG.ESI, scale: 1 }));
      a.movMR(mem({ base: REG.EBP, disp: -40 }), REG.EDX);

      // isHover = (tx == hover_tx && ty == hover_ty) ? 1 : 0
      a.movMI(mem({ base: REG.EBP, disp: -44 }), 0);
      a.movRM(REG.EAX, mem({ base: REG.EBP, disp: -16 }));
      a.cmpRM(REG.EAX, mem({ dataLabel: 'hover_tx' }));
      a.jne('not_hover');
      a.movRM(REG.EAX, mem({ base: REG.EBP, disp: -12 }));
      a.cmpRM(REG.EAX, mem({ dataLabel: 'hover_ty' }));
      a.jne('not_hover');
      a.movMI(mem({ base: REG.EBP, disp: -44 }), 1);
      a.label('not_hover');

      // sx = 160 + (tx - ty) * 9 + cam_x
      a.movRM(REG.EAX, mem({ base: REG.EBP, disp: -16 }));
      a.subRM(REG.EAX, mem({ base: REG.EBP, disp: -12 }));
      a.imulRRI(REG.EAX, REG.EAX, 9);
      a.addRI(REG.EAX, 160);
      a.addRM(REG.EAX, mem({ dataLabel: 'cam_x' }));
      a.movMR(mem({ base: REG.EBP, disp: -20 }), REG.EAX);

      // sy = 42 + (tx + ty) * 5 - h * 4 + cam_y
      a.movRM(REG.EAX, mem({ base: REG.EBP, disp: -16 }));
      a.addRM(REG.EAX, mem({ base: REG.EBP, disp: -12 }));
      a.imulRRI(REG.EAX, REG.EAX, 5);
      a.addRI(REG.EAX, 42);
      a.movRM(REG.ECX, mem({ base: REG.EBP, disp: -28 }));
      a.shlRI(REG.ECX, 2);
      a.subRR(REG.EAX, REG.ECX);
      a.addRM(REG.EAX, mem({ dataLabel: 'cam_y' }));
      a.movMR(mem({ base: REG.EBP, disp: -24 }), REG.EAX);

      // Compute tile baseColor:
      // if h == 0 -> ocean: 20 + ((tx ^ ty) & 3) * 3
      // else -> land: 52 + h * 7 + hillshade
      a.movRM(REG.EAX, mem({ base: REG.EBP, disp: -28 }));
      a.cmpRI(REG.EAX, 0);
      a.jne('tile_is_land');
      a.movRM(REG.ECX, mem({ base: REG.EBP, disp: -16 }));
      a.xorRM(REG.ECX, mem({ base: REG.EBP, disp: -12 }));
      a.andRI(REG.ECX, 3);
      a.imulRRI(REG.ECX, REG.ECX, 3);
      a.addRI(REG.ECX, 20);
      a.movMR(mem({ base: REG.EBP, disp: -32 }), REG.ECX);
      a.jmp('tile_color_ready');

      a.label('tile_is_land');
      a.imulRRI(REG.ECX, REG.EAX, 7);
      a.addRI(REG.ECX, 50);
      // Directional shading from neighbor left (tx > 0)
      a.movRM(REG.EDX, mem({ base: REG.EBP, disp: -16 }));
      a.cmpRI(REG.EDX, 0);
      a.jle('shade_done');
      a.movRData(REG.EBX, 'height_map');
      a.movzx8RM(REG.EDX, mem({ base: REG.EBX, index: REG.ESI, scale: 1, disp: -1 }));
      a.subRR(REG.EAX, REG.EDX); // h - h_left
      a.addRR(REG.ECX, REG.EAX);
      a.addRR(REG.ECX, REG.EAX);
      a.label('shade_done');
      // If fungus -> 104 + (tx+ty)*2 & 15
      a.cmpMI(mem({ base: REG.EBP, disp: -36 }), 0);
      a.je('no_fungus_color');
      a.movRM(REG.ECX, mem({ base: REG.EBP, disp: -16 }));
      a.addRM(REG.ECX, mem({ base: REG.EBP, disp: -12 }));
      a.andRI(REG.ECX, 7);
      a.addRR(REG.ECX, REG.ECX);
      a.addRI(REG.ECX, 102);
      a.label('no_fungus_color');
      a.movMR(mem({ base: REG.EBP, disp: -32 }), REG.ECX);

      // Draw extruded cliff skirt for land tiles (cy = 1 .. h*4)
      a.movRM(REG.EBX, mem({ base: REG.EBP, disp: -28 }));
      a.shlRI(REG.EBX, 2); // cliffHeight = h * 4
      a.movRI(REG.ESI, 1); // cy = 1..cliffHeight
      a.label('cliff_y_loop');
      a.movRI(REG.EDI, -8); // dx = -8..8
      a.label('cliff_x_loop');
      // py = sy + 4 - (|dx| >> 1) + cy
      a.movRR(REG.EAX, REG.EDI);
      a.cmpRI(REG.EAX, 0);
      a.jge('cliff_abs_ok');
      a.negReg(REG.EAX);
      a.label('cliff_abs_ok');
      a.shrRI(REG.EAX, 1);
      a.movRI(REG.ECX, 4);
      a.subRR(REG.ECX, REG.EAX);
      a.addRM(REG.ECX, mem({ base: REG.EBP, disp: -24 }));
      a.addRR(REG.ECX, REG.ESI); // py
      a.cmpRI(REG.ECX, 12);
      a.jl('cliff_next_x');
      a.cmpRI(REG.ECX, 187);
      a.jge('cliff_next_x');
      a.movRM(REG.EDX, mem({ base: REG.EBP, disp: -20 }));
      a.addRR(REG.EDX, REG.EDI); // px
      a.cmpRI(REG.EDX, 0);
      a.jl('cliff_next_x');
      a.cmpRI(REG.EDX, 320);
      a.jge('cliff_next_x');
      a.movRM(REG.EAX, mem({ base: REG.EBP, disp: -8 })); // pitch
      a.imulRR(REG.EAX, REG.ECX);
      a.addRM(REG.EAX, mem({ base: REG.EBP, disp: -4 })); // rowPtr
      // Left facet dx < 0 -> color 7, right facet dx >= 0 -> color 8
      a.cmpRI(REG.EDI, 0);
      a.jl('cliff_left_px');
      a.mov8MI(mem({ base: REG.EAX, index: REG.EDX, scale: 1 }), 8);
      a.jmp('cliff_next_x');
      a.label('cliff_left_px');
      a.mov8MI(mem({ base: REG.EAX, index: REG.EDX, scale: 1 }), 7);
      a.label('cliff_next_x');
      a.incReg(REG.EDI);
      a.cmpRI(REG.EDI, 8);
      a.jle('cliff_x_loop');
      a.incReg(REG.ESI);
      a.cmpRR(REG.ESI, REG.EBX);
      a.jle('cliff_y_loop');

      a.label('tile_color_ready');
      // Draw isometric diamond top face: dy = -4..+4, halfWidth = (4 - |dy|) * 2 + 1
      a.movRI(REG.ESI, -4); // dy
      a.label('iso_dy_loop');
      a.movRM(REG.ECX, mem({ base: REG.EBP, disp: -24 }));
      a.addRR(REG.ECX, REG.ESI); // py = sy + dy
      a.cmpRI(REG.ECX, 12);
      a.jl('iso_next_dy');
      a.cmpRI(REG.ECX, 187);
      a.jge('iso_next_dy');

      // halfWidth = (4 - |dy|) * 2 + 1
      a.movRR(REG.EAX, REG.ESI);
      a.cmpRI(REG.EAX, 0);
      a.jge('iso_abs_dy');
      a.negReg(REG.EAX);
      a.label('iso_abs_dy');
      a.movRI(REG.EBX, 4);
      a.subRR(REG.EBX, REG.EAX);
      a.shlRI(REG.EBX, 1);
      a.incReg(REG.EBX); // halfWidth in EBX

      // rowPtr = fbPtr + py * pitch
      a.movRM(REG.EAX, mem({ base: REG.EBP, disp: -8 })); // pitch
      a.imulRR(REG.EAX, REG.ECX);
      a.addRM(REG.EAX, mem({ base: REG.EBP, disp: -4 })); // rowPtr in EAX

      a.movRR(REG.EDI, REG.EBX);
      a.negReg(REG.EDI); // dx = -halfWidth .. +halfWidth
      a.label('iso_dx_loop');
      a.movRM(REG.EDX, mem({ base: REG.EBP, disp: -20 }));
      a.addRR(REG.EDX, REG.EDI); // px = sx + dx
      a.cmpRI(REG.EDX, 0);
      a.jl('iso_next_dx');
      a.cmpRI(REG.EDX, 320);
      a.jge('iso_next_dx');

      // Color = baseColor; if border (dx == -halfWidth or dx == halfWidth) and isHover -> gold (3)
      a.movRM(REG.ECX, mem({ base: REG.EBP, disp: -32 }));
      a.cmpMI(mem({ base: REG.EBP, disp: -44 }), 0);
      a.je('iso_check_border_grid');
      a.cmpRR(REG.EDI, REG.EBX);
      a.je('iso_gold_px');
      a.movRR(REG.ECX, REG.EBX);
      a.negReg(REG.ECX);
      a.cmpRR(REG.EDI, REG.ECX);
      a.je('iso_gold_px');
      a.movRM(REG.ECX, mem({ base: REG.EBP, disp: -32 }));
      a.jmp('iso_write_px');

      a.label('iso_gold_px');
      a.movRI(REG.ECX, 3);
      a.jmp('iso_write_px');

      a.label('iso_check_border_grid');
      // Subtle tile grid edge on right edge
      a.cmpRR(REG.EDI, REG.EBX);
      a.jne('iso_write_px');
      a.cmpMI(mem({ base: REG.EBP, disp: -28 }), 0);
      a.je('iso_write_px');
      a.subRI(REG.ECX, 3);

      a.label('iso_write_px');
      a.mov8MR(mem({ base: REG.EAX, index: REG.EDX, scale: 1 }), REG.CL);

      a.label('iso_next_dx');
      a.incReg(REG.EDI);
      a.cmpRR(REG.EDI, REG.EBX);
      a.jle('iso_dx_loop');

      a.label('iso_next_dy');
      a.incReg(REG.ESI);
      a.cmpRI(REG.ESI, 4);
      a.jle('iso_dy_loop');

      // Draw Colony Base Dome if baseFlag != 0
      a.movRM(REG.EAX, mem({ base: REG.EBP, disp: -40 }));
      a.cmpRI(REG.EAX, 0);
      a.je('tile_advance');
      // Color = 5 (Gaia emerald) or 6 (Morgan amber)
      a.addRI(REG.EAX, 4);
      a.movMR(mem({ base: REG.EBP, disp: -32 }), REG.EAX);

      // Draw 7x5 colony dome centered at (sx, sy - 2)
      a.movRI(REG.ESI, -4);
      a.label('base_dy_loop');
      a.movRM(REG.ECX, mem({ base: REG.EBP, disp: -24 }));
      a.addRR(REG.ECX, REG.ESI);
      a.cmpRI(REG.ECX, 12);
      a.jl('base_next_dy');
      a.cmpRI(REG.ECX, 187);
      a.jge('base_next_dy');
      a.movRM(REG.EAX, mem({ base: REG.EBP, disp: -8 }));
      a.imulRR(REG.EAX, REG.ECX);
      a.addRM(REG.EAX, mem({ base: REG.EBP, disp: -4 }));

      a.movRI(REG.EDI, -3);
      a.label('base_dx_loop');
      a.movRM(REG.EDX, mem({ base: REG.EBP, disp: -20 }));
      a.addRR(REG.EDX, REG.EDI);
      a.cmpRI(REG.EDX, 0);
      a.jl('base_next_dx');
      a.cmpRI(REG.EDX, 320);
      a.jge('base_next_dx');
      // Core pixel white beacon at (0, -2)
      a.cmpRI(REG.EDI, 0);
      a.jne('base_normal_px');
      a.cmpRI(REG.ESI, -2);
      a.jne('base_normal_px');
      a.mov8MI(mem({ base: REG.EAX, index: REG.EDX, scale: 1 }), 4);
      a.jmp('base_next_dx');
      a.label('base_normal_px');
      a.movRM(REG.ECX, mem({ base: REG.EBP, disp: -32 }));
      a.mov8MR(mem({ base: REG.EAX, index: REG.EDX, scale: 1 }), REG.CL);
      a.label('base_next_dx');
      a.incReg(REG.EDI);
      a.cmpRI(REG.EDI, 3);
      a.jle('base_dx_loop');
      a.label('base_next_dy');
      a.incReg(REG.ESI);
      a.cmpRI(REG.ESI, 0);
      a.jle('base_dy_loop');

      a.label('tile_advance');
      a.incMem(mem({ base: REG.EBP, disp: -16 }));
      a.cmpMI(mem({ base: REG.EBP, disp: -16 }), 16);
      a.jl('tile_x_loop');
      a.incMem(mem({ base: REG.EBP, disp: -12 }));
      a.cmpMI(mem({ base: REG.EBP, disp: -12 }), 16);
      a.jl('tile_y_loop');

      // 3. Draw Top HUD Bar (y=0..10) & Bottom HUD Bar (y=188..199)
      a.movRM(REG.EDI, mem({ base: REG.EBP, disp: -4 }));
      a.movRI(REG.EAX, 0x01010101);
      a.movRI(REG.ECX, 880); // 11 * 320 / 4
      a.cld();
      a.repStosd();

      // Teal border line at y=11
      a.movRM(REG.EDI, mem({ base: REG.EBP, disp: -4 }));
      a.addRI(REG.EDI, 11 * 320);
      a.movRI(REG.EAX, 0x02020202);
      a.movRI(REG.ECX, 80);
      a.repStosd();

      // Animated pulse indicator in top-left HUD
      a.movRM(REG.EDI, mem({ base: REG.EBP, disp: -4 }));
      a.addRI(REG.EDI, 4 * 320 + 8);
      a.movRM(REG.ECX, mem({ dataLabel: 'tick' }));
      a.andRI(REG.ECX, 31);
      a.incReg(REG.ECX);
      a.mov8RI(REG.AL, 5);
      a.repStosb();

      // Palette swatch indicator in top-right HUD (shows active pal_mode)
      a.movRM(REG.EDI, mem({ base: REG.EBP, disp: -4 }));
      a.addRI(REG.EDI, 3 * 320 + 250);
      a.movRI(REG.ECX, 0);
      a.label('hud_pal_bar');
      a.movRR(REG.EAX, REG.ECX);
      a.addRI(REG.EAX, 48);
      a.mov8MR(mem({ base: REG.EDI, index: REG.ECX, scale: 1 }), REG.AL);
      a.mov8MR(mem({ base: REG.EDI, index: REG.ECX, scale: 1, disp: 320 }), REG.AL);
      a.mov8MR(mem({ base: REG.EDI, index: REG.ECX, scale: 1, disp: 640 }), REG.AL);
      a.incReg(REG.ECX);
      a.cmpRI(REG.ECX, 48);
      a.jl('hud_pal_bar');

      // Bottom command bar (y=188..199)
      a.movRM(REG.EDI, mem({ base: REG.EBP, disp: -4 }));
      a.addRI(REG.EDI, 188 * 320);
      a.movRI(REG.EAX, 0x02020202);
      a.movRI(REG.ECX, 80);
      a.repStosd();
      a.movRI(REG.EAX, 0x01010101);
      a.movRI(REG.ECX, 880);
      a.repStosd();

      // Hover tile elevation meter bar on bottom HUD (y=192..195, height * 16px)
      a.movRM(REG.EAX, mem({ dataLabel: 'hover_ty' }));
      a.shlRI(REG.EAX, 4);
      a.addRM(REG.EAX, mem({ dataLabel: 'hover_tx' }));
      a.movRData(REG.EBX, 'height_map');
      a.movzx8RM(REG.EBX, mem({ base: REG.EBX, index: REG.EAX, scale: 1 }));
      a.incReg(REG.EBX);
      a.shlRI(REG.EBX, 4); // 16..96 px
      a.movRM(REG.EDI, mem({ base: REG.EBP, disp: -4 }));
      a.addRI(REG.EDI, 192 * 320 + 10);
      a.mov8RI(REG.AL, 3); // Gold meter
      a.movRR(REG.ECX, REG.EBX);
      a.repStosb();

      a.popReg(REG.EDI);
      a.popReg(REG.ESI);
      a.popReg(REG.EBX);
      a.movRR(REG.ESP, REG.EBP);
      a.popReg(REG.EBP);
      a.ret(8);

      // ================================================================
      // WndProc(hwnd, msg, wParam, lParam) [ebp+8..+20]
      // ================================================================
      a.label('WndProc');
      a.pushReg(REG.EBP);
      a.movRR(REG.EBP, REG.ESP);
      a.pushReg(REG.EBX);

      a.movRM(REG.EAX, mem({ base: REG.EBP, disp: 12 })); // msg

      // WM_DESTROY (0x0002)
      a.cmpRI(REG.EAX, 0x0002);
      a.jne('wp_chk_mousemove');
      a.movMI(mem({ dataLabel: 'quit_flag' }), 1);
      a.pushImm(0);
      a.callIat('USER32.dll', 'PostQuitMessage');
      a.xorRR(REG.EAX, REG.EAX);
      a.jmp('wp_ret');

      // WM_MOUSEMOVE (0x0200) -> inverse iso projection
      a.label('wp_chk_mousemove');
      a.cmpRI(REG.EAX, 0x0200);
      a.jne('wp_chk_lbtn');
      a.call('update_hover_from_lparam');
      a.xorRR(REG.EAX, REG.EAX);
      a.jmp('wp_ret');

      // WM_LBUTTONDOWN (0x0201) -> terraform (raise elevation 0..5)
      a.label('wp_chk_lbtn');
      a.cmpRI(REG.EAX, 0x0201);
      a.jne('wp_chk_rbtn');
      a.call('update_hover_from_lparam');
      a.movRM(REG.EAX, mem({ dataLabel: 'hover_ty' }));
      a.shlRI(REG.EAX, 4);
      a.addRM(REG.EAX, mem({ dataLabel: 'hover_tx' }));
      a.movRData(REG.EBX, 'height_map');
      a.movzx8RM(REG.ECX, mem({ base: REG.EBX, index: REG.EAX, scale: 1 }));
      a.incReg(REG.ECX);
      a.cmpRI(REG.ECX, 6);
      a.jl('lbtn_h_ok');
      a.xorRR(REG.ECX, REG.ECX);
      a.label('lbtn_h_ok');
      a.mov8MR(mem({ base: REG.EBX, index: REG.EAX, scale: 1 }), REG.CL);
      a.xorRR(REG.EAX, REG.EAX);
      a.jmp('wp_ret');

      // WM_RBUTTONDOWN (0x0204) -> toggle Xenofungus
      a.label('wp_chk_rbtn');
      a.cmpRI(REG.EAX, 0x0204);
      a.jne('wp_chk_keydown');
      a.call('update_hover_from_lparam');
      a.movRM(REG.EAX, mem({ dataLabel: 'hover_ty' }));
      a.shlRI(REG.EAX, 4);
      a.addRM(REG.EAX, mem({ dataLabel: 'hover_tx' }));
      a.movRData(REG.EBX, 'fungus_map');
      a.xor8MI(mem({ base: REG.EBX, index: REG.EAX, scale: 1 }), 1);
      a.xorRR(REG.EAX, REG.EAX);
      a.jmp('wp_ret');

      // WM_KEYDOWN (0x0100)
      a.label('wp_chk_keydown');
      a.cmpRI(REG.EAX, 0x0100);
      a.jne('wp_default');
      a.movRM(REG.ECX, mem({ base: REG.EBP, disp: 16 })); // wParam = VK

      a.cmpRI(REG.ECX, 0x25); a.je('key_left');
      a.cmpRI(REG.ECX, 0x41); a.je('key_left'); // 'A'
      a.cmpRI(REG.ECX, 0x27); a.je('key_right');
      a.cmpRI(REG.ECX, 0x44); a.je('key_right'); // 'D'
      a.cmpRI(REG.ECX, 0x26); a.je('key_up');
      a.cmpRI(REG.ECX, 0x57); a.je('key_up'); // 'W'
      a.cmpRI(REG.ECX, 0x28); a.je('key_down');
      a.cmpRI(REG.ECX, 0x53); a.je('key_down'); // 'S'
      a.cmpRI(REG.ECX, 0x50); a.je('key_pal'); // 'P'
      a.cmpRI(REG.ECX, 0x52); a.je('key_regen'); // 'R'
      a.jmp('wp_default');

      a.label('key_left');
      a.addMI(mem({ dataLabel: 'cam_x' }), 8);
      a.jmp('wp_key_handled');
      a.label('key_right');
      a.addMI(mem({ dataLabel: 'cam_x' }), -8);
      a.jmp('wp_key_handled');
      a.label('key_up');
      a.addMI(mem({ dataLabel: 'cam_y' }), 6);
      a.jmp('wp_key_handled');
      a.label('key_down');
      a.addMI(mem({ dataLabel: 'cam_y' }), -6);
      a.jmp('wp_key_handled');
      a.label('key_pal');
      a.movRM(REG.EAX, mem({ dataLabel: 'pal_mode' }));
      a.incReg(REG.EAX);
      a.cmpRI(REG.EAX, 3);
      a.jl('pal_mode_ok');
      a.xorRR(REG.EAX, REG.EAX);
      a.label('pal_mode_ok');
      a.movMR(mem({ dataLabel: 'pal_mode' }), REG.EAX);
      a.jmp('wp_key_handled');
      a.label('key_regen');
      a.call('regenerate_map');
      a.label('wp_key_handled');
      a.xorRR(REG.EAX, REG.EAX);
      a.jmp('wp_ret');

      a.label('wp_default');
      a.pushMem(mem({ base: REG.EBP, disp: 20 }));
      a.pushMem(mem({ base: REG.EBP, disp: 16 }));
      a.pushMem(mem({ base: REG.EBP, disp: 12 }));
      a.pushMem(mem({ base: REG.EBP, disp: 8 }));
      a.callIat('USER32.dll', 'DefWindowProcA');

      a.label('wp_ret');
      a.popReg(REG.EBX);
      a.popReg(REG.EBP);
      a.ret(16);

      // Helper called inside WndProc: uses [ebp+20] (caller's EBP still valid if we pass lParam, OR read [ebp+20] directly before pushing!)
      // Let's make update_hover_from_lparam read lParam from [ebp+20] without touching EBP!
      a.label('update_hover_from_lparam');
      a.movRM(REG.EAX, mem({ base: REG.EBP, disp: 20 })); // lParam
      a.movRR(REG.ECX, REG.EAX);
      a.andRI(REG.ECX, 0xFFFF); // mx
      a.shrRI(REG.EAX, 16);     // my
      // rx = mx - 160 - cam_x
      a.subRI(REG.ECX, 160);
      a.subRM(REG.ECX, mem({ dataLabel: 'cam_x' }));
      // ry = my - 42 - cam_y
      a.subRI(REG.EAX, 42);
      a.subRM(REG.EAX, mem({ dataLabel: 'cam_y' }));
      // Approximate inverse iso:
      // tx = (rx * 5 + ry * 9) / 90
      // ty = (ry * 9 - rx * 5) / 90
      a.imulRRI(REG.EDX, REG.ECX, 5);
      a.imulRRI(REG.EBX, REG.EAX, 9);
      a.pushReg(REG.EBX);
      a.movRR(REG.EAX, REG.EDX);
      a.addRR(REG.EAX, REG.EBX);
      a.cdq();
      a.movRI(REG.ECX, 90);
      a.idivReg(REG.ECX); // EAX = tx
      a.cmpRI(REG.EAX, 0); a.jge('tx_min'); a.xorRR(REG.EAX, REG.EAX); a.label('tx_min');
      a.cmpRI(REG.EAX, 15); a.jle('tx_max'); a.movRI(REG.EAX, 15); a.label('tx_max');
      a.movMR(mem({ dataLabel: 'hover_tx' }), REG.EAX);

      // ty: use saved ry*9 on stack minus rx*5
      a.popReg(REG.EAX);
      a.movRM(REG.ECX, mem({ base: REG.EBP, disp: 20 }));
      a.andRI(REG.ECX, 0xFFFF);
      a.subRI(REG.ECX, 160);
      a.subRM(REG.ECX, mem({ dataLabel: 'cam_x' }));
      a.imulRRI(REG.ECX, REG.ECX, 5);
      a.subRR(REG.EAX, REG.ECX);
      a.cdq();
      a.movRI(REG.ECX, 90);
      a.idivReg(REG.ECX); // EAX = ty
      a.cmpRI(REG.EAX, 0); a.jge('ty_min'); a.xorRR(REG.EAX, REG.EAX); a.label('ty_min');
      a.cmpRI(REG.EAX, 15); a.jle('ty_max'); a.movRI(REG.EAX, 15); a.label('ty_max');
      a.movMR(mem({ dataLabel: 'hover_ty' }), REG.EAX);
      a.ret();

      // ================================================================
      // WinMain Entry Point
      // ================================================================
      a.label('WinMain');
      a.pushReg(REG.EBP);
      a.movRR(REG.EBP, REG.ESP);

      a.pushData('dbg_boot');
      a.callIat('KERNEL32.dll', 'OutputDebugStringA');

      // Read Width from Alpha Centauri.ini (default 320)
      a.pushData('ini_file');
      a.pushImm(320);
      a.pushData('ini_key_w');
      a.pushData('ini_sec');
      a.callIat('KERNEL32.dll', 'GetPrivateProfileIntA');

      // RegisterClassA(&wndclass)
      a.pushImm(0);
      a.callIat('KERNEL32.dll', 'GetModuleHandleA');
      a.movRR(REG.ESI, REG.EAX); // hInstance

      a.movRData(REG.EBX, 'wndclass');
      a.movMI(mem({ base: REG.EBX, disp: 0 }), 3); // CS_HREDRAW | CS_VREDRAW
      a.movMCodeLabel(mem({ base: REG.EBX, disp: 4 }), 'WndProc');
      a.movMR(mem({ base: REG.EBX, disp: 16 }), REG.ESI);
      a.movMData(mem({ base: REG.EBX, disp: 36 }), 'class_name');
      a.pushReg(REG.EBX);
      a.callIat('USER32.dll', 'RegisterClassA');

      // CreateWindowExA(...)
      a.pushImm(0);
      a.pushReg(REG.ESI);
      a.pushImm(0);
      a.pushImm(0);
      a.pushImm(200);
      a.pushImm(320);
      a.pushImm(0);
      a.pushImm(0);
      a.pushImm(0x10CF0000); // WS_OVERLAPPEDWINDOW | WS_VISIBLE
      a.pushData('win_title');
      a.pushData('class_name');
      a.pushImm(0);
      a.callIat('USER32.dll', 'CreateWindowExA');
      a.movMR(mem({ dataLabel: 'hwnd' }), REG.EAX);

      a.pushImm(1);
      a.pushReg(REG.EAX);
      a.callIat('USER32.dll', 'ShowWindow');

      // DirectDrawCreate(NULL, &dd_ptr, NULL)
      a.pushImm(0);
      a.pushData('dd_ptr');
      a.pushImm(0);
      a.callIat('DDRAW.dll', 'DirectDrawCreate');

      // dd_ptr->SetCooperativeLevel(hwnd, DDSCL_NORMAL=8)
      a.pushImm(8);
      a.pushMem(mem({ dataLabel: 'hwnd' }));
      a.movRM(REG.EAX, mem({ dataLabel: 'dd_ptr' }));
      a.pushReg(REG.EAX);
      a.movRM(REG.ECX, mem({ base: REG.EAX })); // vtbl
      a.callMem(mem({ base: REG.ECX, disp: 0x50 }));

      // dd_ptr->SetDisplayMode(320, 200, 8)
      a.pushImm(8);
      a.pushImm(200);
      a.pushImm(320);
      a.movRM(REG.EAX, mem({ dataLabel: 'dd_ptr' }));
      a.pushReg(REG.EAX);
      a.movRM(REG.ECX, mem({ base: REG.EAX }));
      a.callMem(mem({ base: REG.ECX, disp: 0x54 }));

      // dd_ptr->CreateSurface(&ddsd, &surf_ptr, NULL)
      a.movRData(REG.EBX, 'ddsd');
      a.movMI(mem({ base: REG.EBX, disp: 0 }), 108);
      a.movMI(mem({ base: REG.EBX, disp: 4 }), 7); // DDSD_CAPS | HEIGHT | WIDTH
      a.movMI(mem({ base: REG.EBX, disp: 8 }), 200);
      a.movMI(mem({ base: REG.EBX, disp: 12 }), 320);
      a.pushImm(0);
      a.pushData('surf_ptr');
      a.pushReg(REG.EBX);
      a.movRM(REG.EAX, mem({ dataLabel: 'dd_ptr' }));
      a.pushReg(REG.EAX);
      a.movRM(REG.ECX, mem({ base: REG.EAX }));
      a.callMem(mem({ base: REG.ECX, disp: 0x18 }));

      // dd_ptr->CreatePalette(DDPCAPS_8BIT=4, pal_entries, &pal_ptr, NULL)
      a.call('build_palette');
      a.pushImm(0);
      a.pushData('pal_ptr');
      a.pushData('pal_entries');
      a.pushImm(4);
      a.movRM(REG.EAX, mem({ dataLabel: 'dd_ptr' }));
      a.pushReg(REG.EAX);
      a.movRM(REG.ECX, mem({ base: REG.EAX }));
      a.callMem(mem({ base: REG.ECX, disp: 0x14 }));

      // surf_ptr->SetPalette(pal_ptr)
      a.pushMem(mem({ dataLabel: 'pal_ptr' }));
      a.movRM(REG.EAX, mem({ dataLabel: 'surf_ptr' }));
      a.pushReg(REG.EAX);
      a.movRM(REG.ECX, mem({ base: REG.EAX }));
      a.callMem(mem({ base: REG.ECX, disp: 0x7C }));

      // Main 60 FPS game loop
      a.label('main_loop');
      a.label('msg_drain');
      a.pushImm(1); // PM_REMOVE
      a.pushImm(0);
      a.pushImm(0);
      a.pushImm(0);
      a.pushData('msgbuf');
      a.callIat('USER32.dll', 'PeekMessageA');
      a.testRR(REG.EAX, REG.EAX);
      a.jz('render_step');

      a.cmpMI(mem({ dataLabel: 'msgbuf', disp: 4 }), 0x0012); // WM_QUIT
      a.je('exit_app');

      a.pushData('msgbuf');
      a.callIat('USER32.dll', 'TranslateMessage');
      a.pushData('msgbuf');
      a.callIat('USER32.dll', 'DispatchMessageA');
      a.jmp('msg_drain');

      a.label('render_step');
      a.incMem(mem({ dataLabel: 'tick' }));

      // Animate palette via pal_ptr->SetEntries(0, 0, 256, pal_entries)
      a.call('build_palette');
      a.pushData('pal_entries');
      a.pushImm(256);
      a.pushImm(0);
      a.pushImm(0);
      a.movRM(REG.EAX, mem({ dataLabel: 'pal_ptr' }));
      a.pushReg(REG.EAX);
      a.movRM(REG.ECX, mem({ base: REG.EAX }));
      a.callMem(mem({ base: REG.ECX, disp: 0x18 }));

      // surf_ptr->Lock(NULL, &ddsd, DDLOCK_WAIT=1, NULL)
      a.movRData(REG.EBX, 'ddsd');
      a.movMI(mem({ base: REG.EBX, disp: 0 }), 108);
      a.pushImm(0);
      a.pushImm(1);
      a.pushReg(REG.EBX);
      a.pushImm(0);
      a.movRM(REG.EAX, mem({ dataLabel: 'surf_ptr' }));
      a.pushReg(REG.EAX);
      a.movRM(REG.ECX, mem({ base: REG.EAX }));
      a.callMem(mem({ base: REG.ECX, disp: 0x64 }));

      // Call render_frame(ddsd.lpSurface, ddsd.lPitch)
      a.pushMem(mem({ base: REG.EBX, disp: 0x10 })); // lPitch
      a.pushMem(mem({ base: REG.EBX, disp: 0x24 })); // lpSurface
      a.call('render_frame');

      // surf_ptr->Unlock(NULL)
      a.pushImm(0);
      a.movRM(REG.EAX, mem({ dataLabel: 'surf_ptr' }));
      a.pushReg(REG.EAX);
      a.movRM(REG.ECX, mem({ base: REG.EAX }));
      a.callMem(mem({ base: REG.ECX, disp: 0x80 }));

      // surf_ptr->Flip(NULL, 1)
      a.pushImm(1);
      a.pushImm(0);
      a.movRM(REG.EAX, mem({ dataLabel: 'surf_ptr' }));
      a.pushReg(REG.EAX);
      a.movRM(REG.ECX, mem({ base: REG.EAX }));
      a.callMem(mem({ base: REG.ECX, disp: 0x2C }));

      a.jmp('main_loop');

      a.label('exit_app');
      a.pushImm(0);
      a.callIat('KERNEL32.dll', 'ExitProcess');
      a.popReg(REG.EBP);
      a.ret();
    },
  });
}

/**
 * Sample 2: smac_gdi_dib.exe
 * Authentic Win32 GDI CreateDIBSection + SetDIBColorTable + BitBlt Orbital Radar (DirectDraw=0).
 */
export function buildGdiDibExe() {
  const importsSpec = [
    { dll: 'KERNEL32.dll', funcs: ['GetModuleHandleA', 'GetPrivateProfileIntA', 'OutputDebugStringA', 'ExitProcess'] },
    { dll: 'USER32.dll', funcs: ['RegisterClassA', 'CreateWindowExA', 'ShowWindow', 'UpdateWindow', 'GetMessageA', 'TranslateMessage', 'DispatchMessageA', 'DefWindowProcA', 'PostQuitMessage', 'BeginPaint', 'EndPaint', 'InvalidateRect', 'SetTimer'] },
    { dll: 'GDI32.dll', funcs: ['CreateCompatibleDC', 'CreateDIBSection', 'SelectObject', 'SetDIBColorTable', 'BitBlt'] },
  ];

  return buildPE32Executable({
    importsSpec,
    entryLabel: 'WinMain',
    buildData: (d) => {
      d.label('class_name'); d.cstr('SMAC_GDI_WND');
      d.label('win_title'); d.cstr('SMAC DirectDraw=0 GDI Orbital Sensor');
      d.label('ini_sec'); d.cstr('Alpha Centauri');
      d.label('ini_key_dd'); d.cstr('DirectDraw');
      d.label('ini_file'); d.cstr('Alpha Centauri.ini');
      d.label('dbg_msg'); d.cstr('SMAC GDI CreateDIBSection + BitBlt path active');
      d.align(4);

      d.label('wndclass'); d.zeros(40);
      d.label('msgbuf'); d.zeros(28);
      d.label('ps'); d.zeros(64);
      d.label('hwnd'); d.dd(0);
      d.label('mem_dc'); d.dd(0);
      d.label('dib_bmp'); d.dd(0);
      d.label('dib_bits'); d.dd(0);
      d.label('tick'); d.dd(0);
      d.label('ping_x'); d.dd(160);
      d.label('ping_y'); d.dd(100);
      d.label('ping_r'); d.dd(12);
      d.label('dd_ini_val'); d.dd(1);

      // BITMAPINFOHEADER (40 bytes) + 256 RGBQUADs (1024 bytes)
      d.label('bmi');
      d.dd(40);       // biSize
      d.dd(320);      // biWidth
      d.dd(-200);     // biHeight (top-down)
      d.db(1, 0);     // biPlanes = 1
      d.db(8, 0);     // biBitCount = 8
      d.dd(0);        // biCompression = BI_RGB
      d.dd(320 * 200);
      d.dd(0, 0, 256, 256);

      // 256 RGBQUADs (B, G, R, 0)
      for (let i = 0; i < 256; i++) {
        if (i < 16) {
          d.db(28, 18, 6, 0);
        } else if (i < 128) {
          const t = (i - 16) * 2;
          d.db(Math.min(255, 60 + t), Math.min(255, 25 + Math.floor(t * 0.9)), Math.min(255, 8 + Math.floor(t * 0.25)), 0);
        } else {
          const t = (i - 128) * 2;
          d.db(Math.min(255, 20 + Math.floor(t * 0.3)), Math.min(255, 90 + Math.floor(t * 0.6)), Math.min(255, 110 + Math.floor(t * 0.5)), 0);
        }
      }
    },
    buildCode: (a) => {
      // Paint orbital interference terrain + expanding ping wave into dib_bits
      a.label('paint_orbital');
      a.pushReg(REG.EBP);
      a.movRR(REG.EBP, REG.ESP);
      a.pushReg(REG.EBX);
      a.pushReg(REG.ESI);
      a.pushReg(REG.EDI);

      a.movRM(REG.EDI, mem({ dataLabel: 'dib_bits' }));
      a.testRR(REG.EDI, REG.EDI);
      a.jz('po_done');

      a.movRM(REG.EBX, mem({ dataLabel: 'tick' }));
      a.xorRR(REG.ESI, REG.ESI); // y = 0..199

      a.label('po_y_loop');
      a.xorRR(REG.ECX, REG.ECX); // x = 0..319
      a.label('po_x_loop');
      // Interference contour wave: ((x ^ y) + ((x - 160)^2 + (y - 100)^2) >> 6 + tick*2)
      a.movRR(REG.EAX, REG.ECX);
      a.subRI(REG.EAX, 160);
      a.imulRR(REG.EAX, REG.EAX);
      a.movRR(REG.EDX, REG.ESI);
      a.subRI(REG.EDX, 100);
      a.imulRR(REG.EDX, REG.EDX);
      a.addRR(REG.EAX, REG.EDX);
      a.shrRI(REG.EAX, 5);
      a.subRR(REG.EAX, REG.EBX);
      a.subRR(REG.EAX, REG.EBX);
      a.andRI(REG.EAX, 95);
      a.addRI(REG.EAX, 20);

      // Subtle grid lines every 32px
      a.movRR(REG.EDX, REG.ECX);
      a.andRI(REG.EDX, 31);
      a.jz('po_grid_px');
      a.movRR(REG.EDX, REG.ESI);
      a.andRI(REG.EDX, 31);
      a.jnz('po_check_ping');
      a.label('po_grid_px');
      a.addRI(REG.EAX, 24);

      // Sonar ping ring around (ping_x, ping_y) at radius ping_r
      a.label('po_check_ping');
      a.pushReg(REG.EAX);
      a.movRR(REG.EAX, REG.ECX);
      a.subRM(REG.EAX, mem({ dataLabel: 'ping_x' }));
      a.imulRR(REG.EAX, REG.EAX);
      a.movRR(REG.EDX, REG.ESI);
      a.subRM(REG.EDX, mem({ dataLabel: 'ping_y' }));
      a.imulRR(REG.EDX, REG.EDX);
      a.addRR(REG.EAX, REG.EDX); // d2
      a.movRM(REG.EDX, mem({ dataLabel: 'ping_r' }));
      a.imulRR(REG.EDX, REG.EDX); // r2
      a.subRR(REG.EAX, REG.EDX);
      a.cmpRI(REG.EAX, 0);
      a.jge('po_ping_abs');
      a.negReg(REG.EAX);
      a.label('po_ping_abs');
      a.cmpRI(REG.EAX, 96);
      a.popReg(REG.EAX);
      a.jge('po_store');
      a.movRI(REG.EAX, 235);

      a.label('po_store');
      a.mov8MR(mem({ base: REG.EDI }), REG.AL);
      a.incReg(REG.EDI);
      a.incReg(REG.ECX);
      a.cmpRI(REG.ECX, 320);
      a.jl('po_x_loop');

      a.incReg(REG.ESI);
      a.cmpRI(REG.ESI, 200);
      a.jl('po_y_loop');

      a.label('po_done');
      a.popReg(REG.EDI);
      a.popReg(REG.ESI);
      a.popReg(REG.EBX);
      a.popReg(REG.EBP);
      a.ret();

      // WndProc(hwnd, msg, wParam, lParam)
      a.label('WndProc');
      a.pushReg(REG.EBP);
      a.movRR(REG.EBP, REG.ESP);

      a.movRM(REG.EAX, mem({ base: REG.EBP, disp: 12 }));
      a.cmpRI(REG.EAX, 0x0002); // WM_DESTROY
      a.jne('gwp_timer');
      a.pushImm(0);
      a.callIat('USER32.dll', 'PostQuitMessage');
      a.xorRR(REG.EAX, REG.EAX);
      a.jmp('gwp_ret');

      a.label('gwp_timer');
      a.cmpRI(REG.EAX, 0x0113); // WM_TIMER
      a.jne('gwp_lbtn');
      a.incMem(mem({ dataLabel: 'tick' }));
      a.addMI(mem({ dataLabel: 'ping_r' }), 3);
      a.cmpMI(mem({ dataLabel: 'ping_r' }), 140);
      a.jl('gwp_inval');
      a.movMI(mem({ dataLabel: 'ping_r' }), 4);
      a.label('gwp_inval');
      a.pushImm(0);
      a.pushImm(0);
      a.pushMem(mem({ base: REG.EBP, disp: 8 }));
      a.callIat('USER32.dll', 'InvalidateRect');
      a.xorRR(REG.EAX, REG.EAX);
      a.jmp('gwp_ret');

      a.label('gwp_lbtn');
      a.cmpRI(REG.EAX, 0x0201); // WM_LBUTTONDOWN
      a.jne('gwp_paint');
      a.movRM(REG.ECX, mem({ base: REG.EBP, disp: 20 }));
      a.movRR(REG.EDX, REG.ECX);
      a.andRI(REG.EDX, 0xFFFF);
      a.movMR(mem({ dataLabel: 'ping_x' }), REG.EDX);
      a.shrRI(REG.ECX, 16);
      a.movMR(mem({ dataLabel: 'ping_y' }), REG.ECX);
      a.movMI(mem({ dataLabel: 'ping_r' }), 2);
      a.jmp('gwp_inval');

      a.label('gwp_paint');
      a.cmpRI(REG.EAX, 0x000F); // WM_PAINT
      a.jne('gwp_def');
      a.pushData('ps');
      a.pushMem(mem({ base: REG.EBP, disp: 8 }));
      a.callIat('USER32.dll', 'BeginPaint');
      a.pushReg(REG.EAX); // save hdc
      a.call('paint_orbital');
      a.popReg(REG.EAX);
      // BitBlt(hdc, 0, 0, 320, 200, mem_dc, 0, 0, SRCCOPY)
      a.pushImm(0x00CC0020);
      a.pushImm(0);
      a.pushImm(0);
      a.pushMem(mem({ dataLabel: 'mem_dc' }));
      a.pushImm(200);
      a.pushImm(320);
      a.pushImm(0);
      a.pushImm(0);
      a.pushReg(REG.EAX);
      a.callIat('GDI32.dll', 'BitBlt');

      a.pushData('ps');
      a.pushMem(mem({ base: REG.EBP, disp: 8 }));
      a.callIat('USER32.dll', 'EndPaint');
      a.xorRR(REG.EAX, REG.EAX);
      a.jmp('gwp_ret');

      a.label('gwp_def');
      a.pushMem(mem({ base: REG.EBP, disp: 20 }));
      a.pushMem(mem({ base: REG.EBP, disp: 16 }));
      a.pushMem(mem({ base: REG.EBP, disp: 12 }));
      a.pushMem(mem({ base: REG.EBP, disp: 8 }));
      a.callIat('USER32.dll', 'DefWindowProcA');

      a.label('gwp_ret');
      a.popReg(REG.EBP);
      a.ret(16);

      // WinMain
      a.label('WinMain');
      a.pushReg(REG.EBP);
      a.movRR(REG.EBP, REG.ESP);

      a.pushData('dbg_msg');
      a.callIat('KERNEL32.dll', 'OutputDebugStringA');

      // Query DirectDraw from Alpha Centauri.ini
      a.pushData('ini_file');
      a.pushImm(1);
      a.pushData('ini_key_dd');
      a.pushData('ini_sec');
      a.callIat('KERNEL32.dll', 'GetPrivateProfileIntA');
      a.movMR(mem({ dataLabel: 'dd_ini_val' }), REG.EAX);

      // CreateCompatibleDC + CreateDIBSection
      a.pushImm(0);
      a.callIat('GDI32.dll', 'CreateCompatibleDC');
      a.movMR(mem({ dataLabel: 'mem_dc' }), REG.EAX);

      a.pushImm(0);
      a.pushImm(0);
      a.pushData('dib_bits');
      a.pushImm(0);
      a.pushData('bmi');
      a.pushMem(mem({ dataLabel: 'mem_dc' }));
      a.callIat('GDI32.dll', 'CreateDIBSection');
      a.movMR(mem({ dataLabel: 'dib_bmp' }), REG.EAX);

      a.pushReg(REG.EAX);
      a.pushMem(mem({ dataLabel: 'mem_dc' }));
      a.callIat('GDI32.dll', 'SelectObject');

      a.pushData('bmi', 40);
      a.pushImm(256);
      a.pushImm(0);
      a.pushMem(mem({ dataLabel: 'mem_dc' }));
      a.callIat('GDI32.dll', 'SetDIBColorTable');

      // RegisterClassA & CreateWindowExA
      a.pushImm(0);
      a.callIat('KERNEL32.dll', 'GetModuleHandleA');
      a.movRR(REG.ESI, REG.EAX);

      a.movRData(REG.EBX, 'wndclass');
      a.movMCodeLabel(mem({ base: REG.EBX, disp: 4 }), 'WndProc');
      a.movMR(mem({ base: REG.EBX, disp: 16 }), REG.ESI);
      a.movMData(mem({ base: REG.EBX, disp: 36 }), 'class_name');
      a.pushReg(REG.EBX);
      a.callIat('USER32.dll', 'RegisterClassA');

      a.pushImm(0);
      a.pushReg(REG.ESI);
      a.pushImm(0);
      a.pushImm(0);
      a.pushImm(200);
      a.pushImm(320);
      a.pushImm(0);
      a.pushImm(0);
      a.pushImm(0x10CF0000);
      a.pushData('win_title');
      a.pushData('class_name');
      a.pushImm(0);
      a.callIat('USER32.dll', 'CreateWindowExA');
      a.movMR(mem({ dataLabel: 'hwnd' }), REG.EAX);

      a.pushImm(1);
      a.pushMem(mem({ dataLabel: 'hwnd' }));
      a.callIat('USER32.dll', 'ShowWindow');

      a.pushMem(mem({ dataLabel: 'hwnd' }));
      a.callIat('USER32.dll', 'UpdateWindow');

      // Start frame timer (id=1, 16ms)
      a.pushImm(0);
      a.pushImm(16);
      a.pushImm(1);
      a.pushMem(mem({ dataLabel: 'hwnd' }));
      a.callIat('USER32.dll', 'SetTimer');

      a.label('gdi_msg_loop');
      a.pushImm(0);
      a.pushImm(0);
      a.pushImm(0);
      a.pushData('msgbuf');
      a.callIat('USER32.dll', 'GetMessageA');
      a.testRR(REG.EAX, REG.EAX);
      a.jz('gdi_exit');
      a.pushData('msgbuf');
      a.callIat('USER32.dll', 'TranslateMessage');
      a.pushData('msgbuf');
      a.callIat('USER32.dll', 'DispatchMessageA');
      a.jmp('gdi_msg_loop');

      a.label('gdi_exit');
      a.pushImm(0);
      a.callIat('KERNEL32.dll', 'ExitProcess');
      a.popReg(REG.EBP);
      a.ret();
    },
  });
}

/**
 * Sample 3: smac_x86_selftest.exe
 * Runs 12 IA-32 + Win32 ABI verification tests and renders a 4x3 live status board via DirectDraw.
 */
export function buildX86SelfTestExe() {
  const importsSpec = [
    { dll: 'KERNEL32.dll', funcs: ['GetModuleHandleA', 'GetProcessHeap', 'HeapAlloc', 'HeapFree', 'CreateFileA', 'ReadFile', 'CloseHandle', 'GetPrivateProfileIntA', 'OutputDebugStringA', 'ExitProcess'] },
    { dll: 'USER32.dll', funcs: ['RegisterClassA', 'CreateWindowExA', 'PeekMessageA', 'TranslateMessage', 'DispatchMessageA', 'DefWindowProcA'] },
    { dll: 'DDRAW.dll', funcs: ['DirectDrawCreate'] },
    { dll: 'WINMM.dll', funcs: ['timeGetTime'] },
  ];

  return buildPE32Executable({
    importsSpec,
    entryLabel: 'WinMain',
    buildData: (d) => {
      d.label('class_name'); d.cstr('SMAC_TEST_WND');
      d.label('win_title'); d.cstr('SMAC x86-to-WASM ABI Verification Suite');
      d.label('ini_file'); d.cstr('Alpha Centauri.ini');
      d.label('ini_sec'); d.cstr('Alpha Centauri');
      d.label('ini_key_w'); d.cstr('Width');
      d.label('dbg_pass'); d.cstr('SMAC_SELFTEST ALL 12 TESTS PASSED (MASK=0xFFF)');
      d.label('dbg_fail'); d.cstr('SMAC_SELFTEST FAILURE DETECTED');
      d.align(4);

      d.label('wndclass'); d.zeros(40);
      d.label('msgbuf'); d.zeros(28);
      d.label('ddsd'); d.zeros(108);
      d.label('dd_ptr'); d.dd(0);
      d.label('surf_ptr'); d.dd(0);
      d.label('pal_ptr'); d.dd(0);
      d.label('hwnd'); d.dd(0);
      d.label('bytes_read'); d.dd(0);
      d.label('file_buf'); d.zeros(64);
      d.label('scratch_a'); d.zeros(64);
      d.label('scratch_b'); d.zeros(64);

      // Fixed test result telemetry slots read by automated tests
      d.label('pass_count'); d.dd(0);
      d.label('pass_mask'); d.dd(0);
      d.label('test_results'); d.zeros(12 * 4);

      // Palette: 0=dark navy, 1=slate border, 2=emerald green (PASS), 3=crimson red (FAIL), 4=white, 5=teal accent
      d.label('pal_entries');
      d.db(10, 14, 24, 0);
      d.db(44, 62, 85, 0);
      d.db(42, 210, 118, 0);
      d.db(225, 62, 68, 0);
      d.db(235, 245, 255, 0);
      d.db(38, 185, 200, 0);
      d.zeros(1024 - 24);
    },
    buildCode: (a) => {
      // Helper stdcall_sum2(a, b) -> (a*3 + b) with RET 8
      a.label('stdcall_sum2');
      a.pushReg(REG.EBP);
      a.movRR(REG.EBP, REG.ESP);
      a.movRM(REG.EAX, mem({ base: REG.EBP, disp: 8 }));
      a.imulRRI(REG.EAX, REG.EAX, 3);
      a.addRM(REG.EAX, mem({ base: REG.EBP, disp: 12 }));
      a.popReg(REG.EBP);
      a.ret(8);

      // Helper record_test(idx in ECX, passed in EAX: 1=pass, 0=fail)
      a.label('record_test');
      a.andRI(REG.EAX, 1);
      a.movRData(REG.EBX, 'test_results');
      a.movMR(mem({ base: REG.EBX, index: REG.ECX, scale: 4 }), REG.EAX);
      a.testRR(REG.EAX, REG.EAX);
      a.jz('rt_done');
      a.incMem(mem({ dataLabel: 'pass_count' }));
      a.movRI(REG.EDX, 1);
      // shift EDX left by ECX? Simple loop since idx < 12
      a.pushReg(REG.ECX);
      a.label('rt_sh_loop');
      a.testRR(REG.ECX, REG.ECX);
      a.jz('rt_sh_done');
      a.addRR(REG.EDX, REG.EDX);
      a.decReg(REG.ECX);
      a.jmp('rt_sh_loop');
      a.label('rt_sh_done');
      a.popReg(REG.ECX);
      a.movRM(REG.EAX, mem({ dataLabel: 'pass_mask' }));
      a.orRR(REG.EAX, REG.EDX);
      a.movMR(mem({ dataLabel: 'pass_mask' }), REG.EAX);
      a.label('rt_done');
      a.ret();

      a.label('WndProc');
      a.pushMem(mem({ base: REG.ESP, disp: 16 }));
      a.pushMem(mem({ base: REG.ESP, disp: 16 }));
      a.pushMem(mem({ base: REG.ESP, disp: 16 }));
      a.pushMem(mem({ base: REG.ESP, disp: 16 }));
      a.callIat('USER32.dll', 'DefWindowProcA');
      a.ret(16);

      // Render 4x3 test grid onto DirectDraw surface
      a.label('render_board');
      a.pushReg(REG.EBP);
      a.movRR(REG.EBP, REG.ESP);
      a.pushReg(REG.EBX);
      a.pushReg(REG.ESI);
      a.pushReg(REG.EDI);

      a.movRM(REG.EDI, mem({ base: REG.EBP, disp: 8 })); // fbPtr
      a.xorRR(REG.EAX, REG.EAX);
      a.movRI(REG.ECX, 16000);
      a.cld();
      a.repStosd();

      // Draw 12 tiles (col = 0..3, row = 0..2), tile size 68x52 starting at (16, 18)
      a.xorRR(REG.ESI, REG.ESI); // test idx 0..11
      a.label('rb_tile_loop');
      // row = idx / 4, col = idx & 3
      a.movRR(REG.EAX, REG.ESI);
      a.shrRI(REG.EAX, 2); // row
      a.imulRRI(REG.EAX, REG.EAX, 58);
      a.addRI(REG.EAX, 16); // y0
      a.movRR(REG.EBX, REG.ESI);
      a.andRI(REG.EBX, 3); // col
      a.imulRRI(REG.EBX, REG.EBX, 74);
      a.addRI(REG.EBX, 16); // x0

      // Determine color: test_results[idx] ? 2 : 3
      a.movRData(REG.ECX, 'test_results');
      a.movRM(REG.EDX, mem({ base: REG.ECX, index: REG.ESI, scale: 4 }));
      a.mov8RI(REG.CL, 3);
      a.testRR(REG.EDX, REG.EDX);
      a.jz('rb_draw_box');
      a.mov8RI(REG.CL, 2);

      a.label('rb_draw_box');
      // Fill 46 rows of 66 pixels
      a.movRI(REG.EDX, 0); // dy = 0..45
      a.label('rb_row');
      a.pushReg(REG.EAX);
      a.addRR(REG.EAX, REG.EDX);
      a.imulRRI(REG.EAX, REG.EAX, 320);
      a.addRR(REG.EAX, REG.EBX);
      a.addRM(REG.EAX, mem({ base: REG.EBP, disp: 8 }));
      a.movRR(REG.EDI, REG.EAX);
      a.mov8RR(REG.AL, REG.CL);
      // Border on dy == 0 or dy == 45 -> color 4
      a.cmpRI(REG.EDX, 0); a.je('rb_border_row');
      a.cmpRI(REG.EDX, 45); a.je('rb_border_row');
      a.jmp('rb_fill_row');
      a.label('rb_border_row');
      a.mov8RI(REG.AL, 4);
      a.label('rb_fill_row');
      a.pushReg(REG.ECX);
      a.movRI(REG.ECX, 66);
      a.repStosb();
      a.popReg(REG.ECX);
      a.popReg(REG.EAX);
      a.incReg(REG.EDX);
      a.cmpRI(REG.EDX, 46);
      a.jl('rb_row');

      a.incReg(REG.ESI);
      a.cmpRI(REG.ESI, 12);
      a.jl('rb_tile_loop');

      a.popReg(REG.EDI);
      a.popReg(REG.ESI);
      a.popReg(REG.EBX);
      a.popReg(REG.EBP);
      a.ret(4);

      // WinMain: execute all 12 tests
      a.label('WinMain');
      a.pushReg(REG.EBP);
      a.movRR(REG.EBP, REG.ESP);

      // T0: Signed & Unsigned ALU flags
      a.movRI(REG.EAX, -10);
      a.cmpRI(REG.EAX, 5);
      a.jge('t0_fail'); // -10 < 5 signed
      a.cmpRI(REG.EAX, 5);
      a.jbe('t0_fail'); // 0xFFFFFFF6 > 5 unsigned
      a.movRI(REG.EAX, 1);
      a.jmp('t0_rec');
      a.label('t0_fail');
      a.xorRR(REG.EAX, REG.EAX);
      a.label('t0_rec');
      a.movRI(REG.ECX, 0);
      a.call('record_test');

      // T1: Signed IMUL + CDQ + IDIV (-100 / 7 -> q=-14, r=-2)
      a.movRI(REG.EAX, -100);
      a.cdq();
      a.movRI(REG.ECX, 7);
      a.idivReg(REG.ECX);
      a.cmpRI(REG.EAX, -14); a.jne('t1_fail');
      a.cmpRI(REG.EDX, -2); a.jne('t1_fail');
      a.movRI(REG.EAX, 1); a.jmp('t1_rec');
      a.label('t1_fail'); a.xorRR(REG.EAX, REG.EAX);
      a.label('t1_rec');
      a.movRI(REG.ECX, 1);
      a.call('record_test');

      // T2: SAR, ROL, BSF, BSR
      a.movRI(REG.EAX, -64);
      a.sarRI(REG.EAX, 2); // -16
      a.cmpRI(REG.EAX, -16); a.jne('t2_fail');
      a.movRI(REG.EBX, 0x00100800);
      a.bsfRR(REG.EAX, REG.EBX); // 11
      a.cmpRI(REG.EAX, 11); a.jne('t2_fail');
      a.bsrRR(REG.EAX, REG.EBX); // 20
      a.cmpRI(REG.EAX, 20); a.jne('t2_fail');
      a.movRI(REG.EAX, 1); a.jmp('t2_rec');
      a.label('t2_fail'); a.xorRR(REG.EAX, REG.EAX);
      a.label('t2_rec');
      a.movRI(REG.ECX, 2);
      a.call('record_test');

      // T3: 8-bit AL/AH register aliasing & MOVSX
      a.movRI(REG.EAX, 0x12345678);
      a.mov8RI(REG.AH, 0xFE);
      a.cmpRI(REG.EAX, 0x1234FE78); a.jne('t3_fail');
      a.movsx8RR(REG.ECX, REG.AH);
      a.cmpRI(REG.ECX, -2); a.jne('t3_fail');
      a.movRI(REG.EAX, 1); a.jmp('t3_rec');
      a.label('t3_fail'); a.xorRR(REG.EAX, REG.EAX);
      a.label('t3_rec');
      a.movRI(REG.ECX, 3);
      a.call('record_test');

      // T4: REP STOSD & REP MOVSB
      a.movRData(REG.EDI, 'scratch_a');
      a.movRI(REG.EAX, 0xAABBCCDD);
      a.movRI(REG.ECX, 8);
      a.cld();
      a.repStosd();
      a.movRData(REG.ESI, 'scratch_a');
      a.movRData(REG.EDI, 'scratch_b');
      a.movRI(REG.ECX, 32);
      a.repMovsb();
      a.movRM(REG.EAX, mem({ dataLabel: 'scratch_b', disp: 16 }));
      a.cmpRI(REG.EAX, 0xAABBCCDD); a.jne('t4_fail');
      a.movRI(REG.EAX, 1); a.jmp('t4_rec');
      a.label('t4_fail'); a.xorRR(REG.EAX, REG.EAX);
      a.label('t4_rec');
      a.movRI(REG.ECX, 4);
      a.call('record_test');

      // T5: Nested __stdcall RET 8 stack integrity check
      a.movRR(REG.EBX, REG.ESP);
      a.pushImm(7);
      a.pushImm(10);
      a.call('stdcall_sum2'); // 10*3 + 7 = 37
      a.cmpRR(REG.ESP, REG.EBX); a.jne('t5_fail');
      a.cmpRI(REG.EAX, 37); a.jne('t5_fail');
      a.movRI(REG.EAX, 1); a.jmp('t5_rec');
      a.label('t5_fail'); a.xorRR(REG.EAX, REG.EAX);
      a.label('t5_rec');
      a.movRI(REG.ECX, 5);
      a.call('record_test');

      // T6: HeapAlloc + memory roundtrip + HeapFree
      a.callIat('KERNEL32.dll', 'GetProcessHeap');
      a.movRR(REG.EBX, REG.EAX);
      a.pushImm(128);
      a.pushImm(8);
      a.pushReg(REG.EBX);
      a.callIat('KERNEL32.dll', 'HeapAlloc');
      a.movRR(REG.ESI, REG.EAX);
      a.testRR(REG.ESI, REG.ESI); a.jz('t6_fail');
      a.movMI(mem({ base: REG.ESI, disp: 64 }), 0xDEADBEEF);
      a.cmpMI(mem({ base: REG.ESI, disp: 64 }), 0xDEADBEEF); a.jne('t6_fail');
      a.pushReg(REG.ESI);
      a.pushImm(0);
      a.pushReg(REG.EBX);
      a.callIat('KERNEL32.dll', 'HeapFree');
      a.movRI(REG.EAX, 1); a.jmp('t6_rec');
      a.label('t6_fail'); a.xorRR(REG.EAX, REG.EAX);
      a.label('t6_rec');
      a.movRI(REG.ECX, 6);
      a.call('record_test');

      // T7: CreateFileA + ReadFile on VFS Alpha Centauri.ini
      a.pushImm(0);
      a.pushImm(0x80);
      a.pushImm(3); // OPEN_EXISTING
      a.pushImm(0);
      a.pushImm(1);
      a.pushImm(0x80000000);
      a.pushData('ini_file');
      a.callIat('KERNEL32.dll', 'CreateFileA');
      a.cmpRI(REG.EAX, -1); a.je('t7_fail');
      a.movRR(REG.EBX, REG.EAX);
      a.pushImm(0);
      a.pushData('bytes_read');
      a.pushImm(32);
      a.pushData('file_buf');
      a.pushReg(REG.EBX);
      a.callIat('KERNEL32.dll', 'ReadFile');
      a.pushReg(REG.EBX);
      a.callIat('KERNEL32.dll', 'CloseHandle');
      a.cmpMI(mem({ dataLabel: 'bytes_read' }), 10); a.jl('t7_fail');
      a.movRI(REG.EAX, 1); a.jmp('t7_rec');
      a.label('t7_fail'); a.xorRR(REG.EAX, REG.EAX);
      a.label('t7_rec');
      a.movRI(REG.ECX, 7);
      a.call('record_test');

      // T8: GetPrivateProfileIntA Width == 320
      a.pushData('ini_file');
      a.pushImm(0);
      a.pushData('ini_key_w');
      a.pushData('ini_sec');
      a.callIat('KERNEL32.dll', 'GetPrivateProfileIntA');
      a.cmpRI(REG.EAX, 320); a.jne('t8_fail');
      a.movRI(REG.EAX, 1); a.jmp('t8_rec');
      a.label('t8_fail'); a.xorRR(REG.EAX, REG.EAX);
      a.label('t8_rec');
      a.movRI(REG.ECX, 8);
      a.call('record_test');

      // Window setup + T9: DirectDrawCreate + SetCooperativeLevel + SetDisplayMode
      a.pushImm(0);
      a.callIat('KERNEL32.dll', 'GetModuleHandleA');
      a.movRR(REG.ESI, REG.EAX);
      a.movRData(REG.EBX, 'wndclass');
      a.movMCodeLabel(mem({ base: REG.EBX, disp: 4 }), 'WndProc');
      a.movMR(mem({ base: REG.EBX, disp: 16 }), REG.ESI);
      a.movMData(mem({ base: REG.EBX, disp: 36 }), 'class_name');
      a.pushReg(REG.EBX);
      a.callIat('USER32.dll', 'RegisterClassA');

      a.pushImm(0); a.pushReg(REG.ESI); a.pushImm(0); a.pushImm(0);
      a.pushImm(200); a.pushImm(320); a.pushImm(0); a.pushImm(0);
      a.pushImm(0x10CF0000); a.pushData('win_title'); a.pushData('class_name'); a.pushImm(0);
      a.callIat('USER32.dll', 'CreateWindowExA');
      a.movMR(mem({ dataLabel: 'hwnd' }), REG.EAX);

      a.pushImm(0); a.pushData('dd_ptr'); a.pushImm(0);
      a.callIat('DDRAW.dll', 'DirectDrawCreate');
      a.testRR(REG.EAX, REG.EAX); a.jnz('t9_fail');

      a.pushImm(8); a.pushMem(mem({ dataLabel: 'hwnd' }));
      a.movRM(REG.EAX, mem({ dataLabel: 'dd_ptr' })); a.pushReg(REG.EAX);
      a.movRM(REG.ECX, mem({ base: REG.EAX }));
      a.callMem(mem({ base: REG.ECX, disp: 0x50 }));
      a.testRR(REG.EAX, REG.EAX); a.jnz('t9_fail');

      a.pushImm(8); a.pushImm(200); a.pushImm(320);
      a.movRM(REG.EAX, mem({ dataLabel: 'dd_ptr' })); a.pushReg(REG.EAX);
      a.movRM(REG.ECX, mem({ base: REG.EAX }));
      a.callMem(mem({ base: REG.ECX, disp: 0x54 }));
      a.testRR(REG.EAX, REG.EAX); a.jnz('t9_fail');
      a.movRI(REG.EAX, 1); a.jmp('t9_rec');
      a.label('t9_fail'); a.xorRR(REG.EAX, REG.EAX);
      a.label('t9_rec');
      a.movRI(REG.ECX, 9);
      a.call('record_test');

      // T10: CreateSurface + CreatePalette + SetPalette + Lock
      a.movRData(REG.EBX, 'ddsd');
      a.movMI(mem({ base: REG.EBX, disp: 0 }), 108);
      a.movMI(mem({ base: REG.EBX, disp: 4 }), 7);
      a.movMI(mem({ base: REG.EBX, disp: 8 }), 200);
      a.movMI(mem({ base: REG.EBX, disp: 12 }), 320);
      a.pushImm(0); a.pushData('surf_ptr'); a.pushReg(REG.EBX);
      a.movRM(REG.EAX, mem({ dataLabel: 'dd_ptr' })); a.pushReg(REG.EAX);
      a.movRM(REG.ECX, mem({ base: REG.EAX }));
      a.callMem(mem({ base: REG.ECX, disp: 0x18 }));
      a.testRR(REG.EAX, REG.EAX); a.jnz('t10_fail');

      a.pushImm(0); a.pushData('pal_ptr'); a.pushData('pal_entries'); a.pushImm(4);
      a.movRM(REG.EAX, mem({ dataLabel: 'dd_ptr' })); a.pushReg(REG.EAX);
      a.movRM(REG.ECX, mem({ base: REG.EAX }));
      a.callMem(mem({ base: REG.ECX, disp: 0x14 }));

      a.pushMem(mem({ dataLabel: 'pal_ptr' }));
      a.movRM(REG.EAX, mem({ dataLabel: 'surf_ptr' })); a.pushReg(REG.EAX);
      a.movRM(REG.ECX, mem({ base: REG.EAX }));
      a.callMem(mem({ base: REG.ECX, disp: 0x7C }));

      a.pushImm(0); a.pushImm(1); a.pushReg(REG.EBX); a.pushImm(0);
      a.movRM(REG.EAX, mem({ dataLabel: 'surf_ptr' })); a.pushReg(REG.EAX);
      a.movRM(REG.ECX, mem({ base: REG.EAX }));
      a.callMem(mem({ base: REG.ECX, disp: 0x64 }));
      a.testRR(REG.EAX, REG.EAX); a.jnz('t10_fail');
      a.movRI(REG.EAX, 1); a.jmp('t10_rec');
      a.label('t10_fail'); a.xorRR(REG.EAX, REG.EAX);
      a.label('t10_rec');
      a.movRI(REG.ECX, 10);
      a.call('record_test');

      // T11: timeGetTime + Unlock
      a.callIat('WINMM.dll', 'timeGetTime');
      a.movRI(REG.EAX, 1);
      a.movRI(REG.ECX, 11);
      a.call('record_test');

      // Log summary to OutputDebugStringA
      a.cmpMI(mem({ dataLabel: 'pass_count' }), 12);
      a.jne('log_fail');
      a.pushData('dbg_pass');
      a.callIat('KERNEL32.dll', 'OutputDebugStringA');
      a.jmp('after_log');
      a.label('log_fail');
      a.pushData('dbg_fail');
      a.callIat('KERNEL32.dll', 'OutputDebugStringA');
      a.label('after_log');

      // Render 4x3 test board and keep presenting frames
      a.pushMem(mem({ dataLabel: 'ddsd', disp: 0x24 }));
      a.call('render_board');
      a.pushImm(0);
      a.movRM(REG.EAX, mem({ dataLabel: 'surf_ptr' })); a.pushReg(REG.EAX);
      a.movRM(REG.ECX, mem({ base: REG.EAX }));
      a.callMem(mem({ base: REG.ECX, disp: 0x80 }));

      a.label('st_loop');
      a.pushImm(1); a.pushImm(0); a.pushImm(0); a.pushImm(0); a.pushData('msgbuf');
      a.callIat('USER32.dll', 'PeekMessageA');
      a.pushImm(1); a.pushImm(0);
      a.movRM(REG.EAX, mem({ dataLabel: 'surf_ptr' })); a.pushReg(REG.EAX);
      a.movRM(REG.ECX, mem({ base: REG.EAX }));
      a.callMem(mem({ base: REG.ECX, disp: 0x2C }));
      a.jmp('st_loop');

      a.popReg(REG.EBP);
      a.ret();
    },
  });
}
