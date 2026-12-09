# WP Otomasyon

WhatsApp üzerinden gelen mesajları Claude ile işleyip müşterinin veritabanlarında işlem yapan, arayüzsüz tek bir Windows exe.

## Kullanım

```
wpotomasyon.exe            Ayar menüsünü açar (çift tıklama)
wpotomasyon.exe baslat     Botu arka planda başlatır
wpotomasyon.exe durdur     Arka plandaki botu durdurur
wpotomasyon.exe durum      Botun durumunu gösterir
wpotomasyon.exe run        Botu bu pencerede çalıştırır
wpotomasyon.exe --version  Sürümü gösterir
```

- Exe'ye çift tıklanınca her zaman şifreli ayar menüsü açılır. İlk açılışta yönetici şifresi belirlenir ve bir **kurtarma kodu** gösterilir.
- Bot arka planda, pencere olmadan çalışır. Menüden başlatılıp durdurulabilir; menüden çıkınca bot çalışmaya devam eder.
- Aynı anda tek bot çalışır (`bot.pid`). Menüde ayar değişirse çıkışta botun yeniden başlatılması önerilir.
- "Windows açılışında otomatik başlat" Görev Zamanlayıcı'ya görev ekler (yönetici izni varsa bilgisayar açılışında SYSTEM hesabıyla, yoksa kullanıcı oturum açınca).

Exe'nin yanında oluşan dosyalar:

| Dosya / klasör | İçerik |
| --- | --- |
| `wpotomasyon.config` | Ayarlar. Parolalar ve lisans anahtarı şifreli (Windows DPAPI). Başka bilgisayarda açılmaz. |
| `log/` | Günlük log dosyaları. 30 günden eskiler silinir. Tüm SQL işlemleri `AUDIT` satırı olarak yazılır. |
| `oturum/` | WhatsApp oturumu (sonraki aşama). |
| `bot.pid`, `bot.status.json` | Çalışan botun süreç numarası ve durumu. |

## WhatsApp

İki bağlantı tipi var, ayar menüsü → WhatsApp bağlantısı:

- **QR ile bağlı cihaz (Baileys):** Numara bir telefonda (WhatsApp veya WhatsApp Business uygulaması) açık olmalı.
  Menüden QR okutulur veya eşleştirme kodu girilir. Oturum `oturum/` klasöründe saklanır. Resmi olmayan yöntemdir; numara kısıtlanabilir.
- **Resmi Business Cloud API:** Numara telefonda açık olmak zorunda değil. Meta webhook'u sunucuya gelir,
  exe mesajları sunucudan çeker. Numara bilgileri ve Meta anahtarı yönetim panelinden lisansa tanımlanır.

Sadece "Yetkili WhatsApp numaraları" listesindeki numaralara cevap verilir. Komutlar: `/durum`, `/yardim`.

Test kanalı sürümleri (`-beta`), sunucu hazır olana kadar lisanssız çalışabilir (Claude ve Business API kapalı).

## Veritabanları ve yetkiler

- MSSQL, MySQL/MariaDB, PostgreSQL, SQLite. Aynı anda birden fazla bağlantı, farklı tiplerde.
- MSSQL için iki giriş tipi: SQL Server girişi veya Windows girişi (NTLM: alan adı + Windows kullanıcı adı + parola).
- Her bağlantıya ayrı yetki: okuma, ekleme, güncelleme, silme.
- CREATE / ALTER / DROP / TRUNCATE her zaman yasak.
- UPDATE / DELETE için WHERE zorunlu. Tek seferde tek komut.
- İzinli tablolar ve gizli kolonlar. Gizli kolonlar Claude'a gösterilen şemada da yoktur.
- Yazma işlemleri WhatsApp'ta onay alınmadan çalışmaz.

## Geliştirme

```
bun install
bun run dev            # botu çalıştırır
bun run ayar           # ayar menüsü
bun test
bun run typecheck
bun run build:win      # dist/wpotomasyon.exe
```

## Build ve dağıtım

GitHub Actions (`.github/workflows/build.yml`):

- Her push: test exe'si derlenir, Actions sayfasında **Artifacts** altından indirilir.
- `v1.2.0` etiketi: stable Release.
- `v1.2.0-beta.1` etiketi: test kanalı, pre-release.

Etiket atmak: `git tag v0.1.0 && git push origin v0.1.0`

Etiket atmadan yayınlamak: GitHub → Actions → Build → **Run workflow** → `release_version` alanına
`0.1.0-beta.2` (test kanalı) veya `0.1.0` (stable) yaz.

## Otomatik güncelleme

- Kaynak: bu reponun GitHub Releases sayfası.
- Kanal: `stable` (normal sürümler) veya `test` (beta dahil). Varsayılan, exe'nin kendi kanalı; menüden değiştirilebilir.
- Bot açıkken ilk kontrol 1 dk sonra, sonra 6 saatte bir yapılır. Yeni sürüm indirilir, SHA-256 doğrulanır,
  exe değiştirilir ve bot yeni sürümle yeniden başlar. Eski exe `.old` olarak kalır, sonraki açılışta silinir.
- Elle: menü → Güncellemeler, veya `wpotomasyon.exe guncelle`.
- Menüden kapatılabilir (otomatik güncelleme açık/kapalı).

## Sunucu

Claude çağrıları ve lisans kontrolü `https://wpotomasyon.tunahansirin.com/api/v1` üzerinden yapılır.
Anthropic API anahtarı exe'de bulunmaz. Sözleşme: [docs/api-sozlesmesi.md](docs/api-sozlesmesi.md).
