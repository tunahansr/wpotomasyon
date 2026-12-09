# Exe ↔ Sunucu API Sözleşmesi (v1)

Taban adres: `https://wpotomasyon.tunahansirin.com/api/v1`

Tüm istek ve cevaplar JSON. Hata cevabı her zaman şu şekilde:

```json
{ "ok": false, "error": { "code": "LICENSE_SUSPENDED", "message": "Lisans askıya alındı" } }
```

Hata kodları: `INVALID_LICENSE`, `LICENSE_EXPIRED`, `LICENSE_SUSPENDED`, `MACHINE_LIMIT`,
`MACHINE_MISMATCH`, `QUOTA_EXCEEDED`, `UNAUTHORIZED`, `RATE_LIMITED`, `UPSTREAM_ERROR`, `BAD_REQUEST`.

## 1. Lisans aktivasyonu

`POST /license/activate`

```json
{
  "licenseKey": "WPO-XXXX-XXXX-XXXX-XXXX",
  "machineId": "sha256-hex",
  "hostname": "MUHASEBE-PC",
  "appVersion": "1.0.0",
  "channel": "stable"
}
```

Cevap `200`:

```json
{
  "ok": true,
  "token": "<oturum JWT, 24 saat geçerli>",
  "tokenExpiresAt": "2026-12-10T12:00:00Z",
  "license": {
    "customerName": "Örnek Ltd.",
    "plan": "standart",
    "expiresAt": "2027-12-09T00:00:00Z",
    "limits": { "monthlyRequests": 5000, "monthlyTokens": 5000000 }
  }
}
```

- Lisans ilk aktivasyonda makineye bağlanır. Lisansın `maxMachines` sınırı aşılırsa `MACHINE_LIMIT`.
- Exe, token süresi dolmadan önce bu çağrıyı tekrar yapar.

## 2. Heartbeat (durum bildirimi)

`POST /license/heartbeat` — Başlık: `Authorization: Bearer <token>`

```json
{
  "appVersion": "1.0.0",
  "channel": "stable",
  "status": { "whatsapp": "connected", "databases": 2, "uptimeSec": 3600 }
}
```

Cevap:

```json
{
  "ok": true,
  "active": true,
  "message": null,
  "usage": { "monthRequests": 1240, "monthTokens": 830000 },
  "latest": { "stable": "1.0.3", "test": "1.1.0-beta.2" }
}
```

- `active: false` ise exe botu durdurur ve `message` alanını loga yazar.
- Exe bunu 5 dakikada bir çağırır.

## 3. Claude çağrısı (proxy)

`POST /claude/messages` — Başlık: `Authorization: Bearer <token>`

Gövde, Anthropic Messages API gövdesinin bir alt kümesidir. **`model` gönderilmez**; sunucu panelden seçilen modeli kullanır.

```json
{
  "system": "...",
  "messages": [ { "role": "user", "content": "..." } ],
  "tools": [ ... ],
  "tool_choice": { "type": "auto" },
  "max_tokens": 2048,
  "metadata": { "conversationId": "905xxxxxxxxx", "requestKind": "chat" }
}
```

Cevap: Anthropic'in cevabı **olduğu gibi** döner (`id`, `content`, `stop_reason`, `usage` ...).
Ek olarak `x-wpo-month-requests` ve `x-wpo-month-tokens` başlıkları döner.

- Sunucu mesaj içeriğini **kaydetmez**. Sadece meta veri kaydeder: zaman, lisans, model,
  giriş/çıkış token, önbellek token'ları, maliyet, süre, durum kodu, `requestKind`.
- `conversationId` kaydedilecekse sunucu bunu hash'leyerek saklar.
- Limit aşılırsa `429` + `QUOTA_EXCEEDED`.
- Zaman aşımı: 120 sn.

## 4. Güncelleme bilgisi

`GET /updates/latest?channel=stable|test` — Başlık: `Authorization: Bearer <token>`

```json
{ "ok": true, "version": "1.0.3", "url": "https://.../wpotomasyon.exe", "sha256": "hex", "notes": "..." }
```

- İlk sürümde sunucu bu bilgiyi GitHub Releases'tan okuyup önbellekler.
