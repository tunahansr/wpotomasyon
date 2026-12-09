export type DbType = "mssql" | "mysql" | "postgres" | "sqlite";

export const DB_TYPE_LABELS: Record<DbType, string> = {
  mssql: "MSSQL",
  mysql: "MySQL / MariaDB",
  postgres: "PostgreSQL",
  sqlite: "SQLite",
};

export const DEFAULT_PORTS: Record<DbType, number> = {
  mssql: 1433,
  mysql: 3306,
  postgres: 5432,
  sqlite: 0,
};

/** Bir bağlantı üzerinde açılıp kapatılabilen işlemler. */
export interface DbPermissions {
  read: boolean;
  insert: boolean;
  update: boolean;
  delete: boolean;
}

export const DEFAULT_PERMISSIONS: DbPermissions = {
  read: true,
  insert: false,
  update: false,
  delete: false,
};

export interface DbConnectionConfig {
  id: string;
  /** Claude'un ve kullanıcının göreceği kısa ad. Örnek: muhasebe */
  name: string;
  type: DbType;
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  /** DPAPI ile korunan ana anahtarla şifrelenmiş parola. */
  passwordEnc?: string;
  /** Sadece SQLite için. */
  filePath?: string;
  /**
   * MSSQL kimlik doğrulama:
   * - "sql": SQL Server kullanıcı adı/parola
   * - "windows": Windows hesabı (NTLM). Alan adı + Windows kullanıcı adı + Windows parolası.
   * - "integrated": Parolasız; exe'yi çalıştıran Windows oturumuyla giriş (SSPI).
   */
  authType?: "sql" | "windows" | "integrated";
  /** MSSQL Windows girişi için alan adı (domain) veya bilgisayar adı. */
  domain?: string;
  /** MSSQL: TLS kullan. */
  encrypt?: boolean;
  /** MSSQL: kendinden imzalı sertifikaya güven. */
  trustServerCertificate?: boolean;
  permissions: DbPermissions;
  /** Boşsa tüm tablolar serbest. Büyük/küçük harf duyarsız. */
  allowedTables: string[];
  /** "tablo.kolon" veya sadece "kolon" (tüm tablolarda). Claude bunları hiç görmez. */
  hiddenColumns: string[];
  maxRows: number;
  timeoutSec: number;
}

export type Role = "yonetici" | "personel";

export interface AuthorizedUser {
  /** Ülke koduyla, sadece rakam. Örnek: 905551112233 */
  phone: string;
  name: string;
  role: Role;
}

export interface AdminAuth {
  /** scrypt$N$r$p$salt$hash */
  passwordHash: string;
  recoveryHash: string;
  failedAttempts: number;
  /** ISO tarih; dolmadan giriş yapılamaz. */
  lockedUntil: string | null;
}

export interface AppConfig {
  version: 1;
  admin: AdminAuth | null;
  /** DPAPI (Windows) ile korunan rastgele ana anahtar. */
  masterKeyProtected: string | null;
  licenseKeyEnc: string | null;
  serverBaseUrl: string;
  /** Güncelleme kanalı. Kullanıcı seçmediyse exe'nin kendi kanalı kullanılır (bkz. ConfigStore.channel). */
  channel: "stable" | "test";
  channelSetByUser?: boolean;
  /** Bot yeni sürümü kendiliğinden kursun mu? */
  autoUpdate?: boolean;
  whatsapp: { provider: "baileys" | "cloud" };
  databases: DbConnectionConfig[];
  users: AuthorizedUser[];
}

export const DEFAULT_SERVER_URL = "https://wpotomasyon.tunahansirin.com/api/v1";

export function emptyConfig(): AppConfig {
  return {
    version: 1,
    admin: null,
    masterKeyProtected: null,
    licenseKeyEnc: null,
    serverBaseUrl: DEFAULT_SERVER_URL,
    channel: "stable",
    whatsapp: { provider: "baileys" },
    databases: [],
    users: [],
  };
}
