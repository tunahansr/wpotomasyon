# WP Otomasyon

WhatsApp üzerinden gelen mesajları Claude ile işleyip müşterinin veritabanlarında işlem yapan, arayüzsüz tek bir Windows exe.

## Kullanım

```
wpotomasyon.exe            Botu çalıştırır
wpotomasyon.exe ayar       Şifreli ayar menüsünü açar
wpotomasyon.exe --version  Sürümü gösterir
```

İlk `ayar` açılışında yönetici şifresi belirlenir ve bir **kurtarma kodu** gösterilir.

Exe'nin yanında oluşan dosyalar:

| Dosya / klasör | İçerik |
| --- | --- |
| `wpotomasyon.config` | Ayarlar. Parolalar ve lisans anahtarı şifreli (Windows DPAPI). Başka bilgisayarda açılmaz. |
| `log/` | Günlük log dosyaları. 30 günden eskiler silinir. Tüm SQL işlemleri `AUDIT` satırı olarak yazılır. |
| `oturum/` | WhatsApp oturumu (sonraki aşama). |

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

## Sunucu

Claude çağrıları ve lisans kontrolü `https://wpotomasyon.tunahansirin.com/api/v1` üzerinden yapılır.
Anthropic API anahtarı exe'de bulunmaz. Sözleşme: [docs/api-sozlesmesi.md](docs/api-sozlesmesi.md).
