// Build sırasında `--define` ile doldurulur. Geliştirmede varsayılanlar kullanılır.
declare const __APP_VERSION__: string | undefined;
declare const __APP_CHANNEL__: string | undefined;

export const APP_VERSION: string =
  typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "0.0.0-dev";

export const APP_CHANNEL: "stable" | "test" =
  typeof __APP_CHANNEL__ !== "undefined" && __APP_CHANNEL__ === "stable" ? "stable" : "test";
