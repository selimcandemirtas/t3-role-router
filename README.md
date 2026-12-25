# t3-role-router

T3 Code için sıfır bağımlılıklı, deterministik, rol tabanlı model yönlendirici (MCP sunucusu + CLI + kaçış bekçisi + tek komutluk setup).

## Özellikler
- **Switcheroo yok:** Orkestratör önce `route_resolve` MCP aracını çağırır, dönen gerçek `target` ile T3 Code'un doğal `delegate_task` aracını başlatır. Alt ajanlar T3 Code subagent arayüzüne %100 doğal yansır.
- **Tüm orkestratörlerde çalışır:** Claude, Antigravity (Gemini), Codex (`codex` ve `codex_sci`) ve OpenCode.
- **Mod 1 (Auto + Aile Bazlı Preferred & Marj):** Haftalık kalanı `>= %20` (ve 5 saatlik penceresi `< %100`) adaylar arasından en yüksek haftalık kalana bakar. Rolün `preferred` ailesindeki (`gpt` → `codex` ve `codex_sci` arasından en dolu olanı) en yüksek aday, genel maksimumun `marj` (%10 / role özel) içindeyse o kazanır.
- **Mod 2 (Pin):** Sağlayıcı adı verildiğinde tam o hesaba sabitler (`claude`, `gpt`, `gpt-sci`, `gemini`, `free`).
- **Merdiven kaydırma (`+1`, `+2`, `-1`, `-2`):** Her sağlayıcının kendi sıralı model/efor merdiveninde kademe yükseltir veya düşürür.
- **`drain`:** Haftalık eşiği kapatıp %0 kalana kadar izin verir (5 saatlik %100 doluysa yine engeller).
- **Paralel dağıtım (`spread`) ve çapraz aile (`previousFamily`):** N paralel alt ajanı uygun sağlayıcılara dağıtır veya incelemede farklı aile seçer.
- **Kaçış bekçisi (`guard-hook.mjs`, Claude Code):** Yalnızca kullanıcı `@rol` etiketi (`@acemi-player`, `@frontend`, vb.) yazdığında devreye girer; `route_resolve` bileti olmadan doğrudan `delegate_task` çağrılırsa hedefi değiştirmek yerine reddeder. `@rol` yazılmadığında klasik T3 Code akışı aynen çalışır.

## Kurulum (Her Cihazda Tek Komut)

Windows (PowerShell):
```powershell
.\setup.ps1
```

macOS / Linux:
```bash
./setup.sh
```

Veya doğrudan:
```bash
node setup.mjs
```

Kurulum şunları otomatik ve mevcut ayarlarınızı bozmadan (idempotent) yapar:
1. Dosyaları `~/.t3-router/` altına kopyalar (`config.json` varsa ezmez; sıfırlamak için `--force-config`).
2. Global orkestratör kurallarını `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.codex-sci/AGENTS.md` (varsa) ve `~/.gemini/GEMINI.md` içine işaretli blok olarak ekler (`--no-rules` ile atlanabilir).
3. Claude Code kaçış bekçisini mevcut hook'ları (ör. Orca) koruyarak `~/.claude/settings.json` içine ekler (`--no-guard` ile atlanır, `--uninstall-guard` ile kaldırılır).
4. T3 Code ortamındaysa `t3_role_router` MCP kaydını otomatik yapar, değilse tek adımlık kayıt bilgisini yazdırır.

## Kısa Sözdizimi Örnekleri (`spec`)
- `@acemi-player` → Mod 1 (auto), eşik aktif
- `@acemi-player x4 spread` → 4 paralel acemi tester'ı uygun sağlayıcılara dağıt
- `@frontend +1` → Mod 1 (`gpt` ailesi preferred, marj %15), merdivende 1 üst kademe
- `@frontend claude -1` → Mod 2 (`claude`), `sonnet-5-6 low`
- `@backend claude +1 drain` → Mod 2 (`claude`), `opus-5-6 high`, eşik kapalı
- `#elle üç modele tartıştır` → Mesaj başında `#elle` ile manuel seçim

## GitHub ile Çoklu Cihaz Config Senkronu
`~/.t3-router/config.json` içindeki `"remoteConfigUrl"` alanına GitHub raw URL'nizi yazın; diğer cihazlarda `route_sync_config` aracıyla veya `node ~/.t3-router/src/cli.mjs sync` komutuyla güncel config'i tek seferde çekin.
