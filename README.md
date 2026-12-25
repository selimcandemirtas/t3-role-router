# t3-role-router

T3 Code için sıfır bağımlılıklı, deterministik, rol tabanlı model yönlendirici (MCP sunucusu + CLI + uçtan uca deterministik kaçış bekçisi + tek komutluk setup).

## Özellikler
- **Switcheroo yok:** Orkestratör önce `route_resolve` MCP aracını çağırır, dönen gerçek `target` ile T3 Code'un doğal `delegate_task` aracını başlatır. Alt ajanlar T3 Code subagent arayüzüne %100 doğal yansır.
- **Tüm orkestratörlerde çalışır:** Claude, Antigravity (Gemini), Codex (`codex` ve `codex_sci`) ve OpenCode.
- **Otomatik kota + aile bazlı Preferred & Marj:** Haftalık kalanı `>= %20` (ve 5 saatlik penceresi `< %100`) ücretli adaylar arasından en yüksek haftalık kalana bakar. Rolün `preferred` ailesindeki (`gpt` → `codex` ve `codex_sci` arasından en dolu olanı) en yüksek aday, genel maksimumun `marj` (%10 / role özel) içindeyse o kazanır.
- **Otomatik ücretsiz fallback (`deepseek` → `glm`):** Tüm ücretli modeller `%20` eşiğinin altına düştüğünde (veya 5 saatlik sınırları dolduğunda), otomatik olarak önce **`deepseek`** (`opencode/deepseek-v4.1-flash-free`), katalogda yoksa veya hata verirse **`glm`** (`openrouter/z-ai/glm-5.3:free`) devreye girer. (`!free` yazarak fallback kapatılabilir.)
- **Zengin deterministik sözdizimi:**
  - Tek sağlayıcı sabitleme: `@frontend claude`, `@backend deepseek`, `@advisor glm`
  - Çoklu sağlayıcı havuzu: `@acemi-player x5 claude gemini +2 drain`
  - Dışlama: `@acemi-player x3 spread !gpt`, `@backend !free`
  - Sabit basamak (vites kilidi): `@frontend claude =5`, `@acemi-player deepseek =2`
  - Tam sayısal dağılım: `@acemi-player 2:claude 3:gemini +1 drain`
  - Merdiven kaydırma (`+1`, `+2`, `-1`, `-2`), `drain`, `spread`, `cross`, `free`
- **Uçtan uca deterministik bekçi (`guard-hook.mjs`, Claude Code):**
  - Yalnızca kullanıcı `@rol` etiketi yazdığında devreye girer (`UserPromptSubmit` tamamen sessiz çalışır).
  - Ham kullanıcı mesajındaki `@rol ...` ifadesini regex + deterministik parser ile kendisi çıkarır; LLM `route_resolve`'ı farklı/eksik bayrakla çağırırsa `PreToolUse` reddeder.
  - `delegate_task` yalnızca `route_resolve` tarafından kesilmiş tek kullanımlık biletle birebir eşleşirse geçer.
  - `@rol` yazılmadığında veya `#elle` / `#manual` kullanıldığında klasik T3 Code akışı aynen çalışır.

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

Kurulum şunları mevcut ayarlarınızı bozmadan (idempotent) yapar:
1. Dosyaları `~/.t3-router/` altına kopyalar (`config.json` varsa ezmez; varsayılana sıfırlamak için `--force-config`).
2. Global orkestratör kurallarını `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.codex-sci/AGENTS.md` (varsa) ve `~/.gemini/GEMINI.md` içine işaretli blok olarak ekler (`--no-rules` ile atlanabilir).
3. Claude Code kaçış bekçisini mevcut hook'ları (ör. Orca, Hindsight) koruyarak `~/.claude/settings.json` içine ekler (`--no-guard` ile atlanır, `--uninstall-guard` ile kaldırılır).
4. T3 Code ortamındaysa `t3_role_router` MCP kaydını otomatik yapar, değilse tek adımlık kayıt bilgisini yazdırır.

## Kısa Sözdizimi Örnekleri (`spec`)
- `@acemi-player` → Otomatik (ücretliler `< %20` ise otomatik `deepseek` → `glm`)
- `@acemi-player x5 claude gemini +2 drain` → Sadece `{claude, gemini}` havuzuna 5 paralel ajan dağıt, `+2` basamak, eşik kapalı
- `@acemi-player 2:claude 3:gemini +1` → Tam 2 Claude + 3 Gemini, `+1` basamak
- `@acemi-player x3 spread !gpt` → GPT ailesi hariç 3 paralel ajan dağıt
- `@frontend claude =5` → Claude merdiveninde doğrudan 5. basamak (`opus-5-6 high`)
- `@backend deepseek +1` → DeepSeek `high`
- `@advisor glm` → GLM `max`
- `@acemi-player free` → Ücretsiz havuz (`deepseek` varsa o, yoksa `glm`)
- `#elle üç modele tartıştır` → Mesaj başında `#elle` ile klasik T3 Code akışı

## GitHub ile Çoklu Cihaz Config Senkronu
`~/.t3-router/config.json` içindeki `"remoteConfigUrl"` alanından güncel `config.default.json` tek komutla çekilebilir:
- MCP üzerinden: `route_sync_config`
- CLI üzerinden: `node ~/.t3-router/src/cli.mjs sync`
