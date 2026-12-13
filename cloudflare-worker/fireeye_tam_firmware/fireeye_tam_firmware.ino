/*
  ============================================================================
  FireEye — Deneyap Kart 1A TAM FIRMWARE (HTTP + uygulamadan eslestirme)
  ============================================================================
  MQTT / HiveMQ yok. Sunucu: Cloudflare Worker (saf HTTP).
    - 5 sn'de bir  -> POST /device/report        (telemetri)
    - 2.5 sn'de bir-> GET  /device/command       (panelden komut: kapat, esik:...)

  ESLESTIRME (yeni):
    Kart artik token/key'i kodun icine yazmak zorunda degil.
    Uygulama kartin AP'sine baglanip su sirayla komut gonderir:
        esle:<6 haneli kod>      -> ESLEME:KOD_OK
        key:<device_key>         -> ESLEME:KEY_OK
        token:<fe_...>           -> ESLEME:TOKEN_OK
        ssid:<ev wifi adi>       -> (kaydedilir)
        sifre:<ev wifi sifresi>  -> (kaydedilir + baglanir)
    Hepsi NVS'e yazilir; elektrik kesilse de kalir.
    AP adi/sifre ve eslesme kodu LCD'de 20 sn gosterilir.
    Kart eslesmemisse LCD'de eslestirme ekrani surekli kalir.

  Uygulama tarafi (AP + TCP 8080) KORUNDU:
    - ssid: / sifre: / kapat / durum / esik:<n> / buzzer_test / sicaklik / nem
    - Yeni: esle:<kod> / key:<...> / token:<...> / eslekod / sifirla

  Yardimci komutlar (seri monitor veya uygulama):
    eslekod      -> ESLEME:KOD=123456   (ekranda kacirdiysan)
    sifirla      -> NVS temizlenir, kart yeniden baslar
  ============================================================================
*/

#include <time.h>
#include <deneyap.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <RTClib.h>
#include <DHT.h>
#include <SPI.h>
#include <MFRC522.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <Preferences.h>

// --- Non-blocking ag isleri icin FreeRTOS kuyruklari ---
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/task.h>

// ------------------------- SUNUCU / CIHAZ AYARLARI -------------------------
const char* WORKER_BASE  = "https://api.technoweb.win";

// YEDEK bilgiler: NVS'te eslestirme yoksa bunlar kullanilir.
// Uygulamadan eslestirme yapildiysa bu satirlar yok sayilir.
const char* DEFAULT_DEVICE_KEY   = "testpertinaks23-ce2182";
const char* DEFAULT_DEVICE_TOKEN = "fe_zfgzvL0vBYOovEBUSCpW0oCYDOBRAnJU";

const unsigned long TELEMETRY_INTERVAL_MS = 5000UL;   // sunucuya veri gonderme
const unsigned long COMMAND_POLL_MS       = 2500UL;   // panelden komut okuma
const unsigned long HTTP_TIMEOUT_MS       = 6000UL;

// Seri monitorden gelen her karakteri ekrana bas (teshis). 0 yapinca susar.
#define SERI_ECHO 1
// Satir sonu gelmezse bu kadar sessizlikten sonra komutu isle
const unsigned long SERI_SATIR_BEKLEME_MS = 600UL;

// ------------------------- ESLESTIRME (PAIRING) -------------------------
// Kart acildiktan sonra bu sure boyunca key/token yazilabilir (kolay kurulum).
const unsigned long PAIRING_BOOT_WINDOW_MS = 10UL * 60UL * 1000UL;
// "esle:<kod>" dogru girilirse bu sure boyunca tekrar yazilabilir.
const unsigned long PAIRING_CODE_WINDOW_MS = 2UL * 60UL * 1000UL;
// Lcd'de eslestirme ekrani ne kadar kalsin
const unsigned long PAIRING_SCREEN_MS      = 20UL * 1000UL;

// ------------------------- PIN TANIMLARI ------------------------
// Deneyap Kart 1A RFID (SPI) Pin Haritasi
#define RFID_RST_PIN   D0
#define RFID_SS_PIN    D4
#define RFID_SCK_PIN   D13
#define RFID_MISO_PIN  D6
#define RFID_MOSI_PIN  D7

#define DHT_PIN        D12
#define DHT_TYPE       DHT11
#define BUZZER_PIN     D1
#define MQ2_PIN        A1

// ------------------------- ESIK / SURE AYARLARI -------------------------
int GAS_THRESHOLD = 4000;
int GAS_CLEAR_MARGIN = 300;
const unsigned long SILENCE_WAIT_MS      = 50UL * 1000UL;
const unsigned long DHT_READ_INTERVAL_MS = 2000;
const unsigned long LCD_REFRESH_MS       = 500;
const unsigned long GAS_CLEAR_CHECK_MS   = 2000;

// ------------------------- NESNELER -------------------------
LiquidCrystal_I2C lcd(0x27, 20, 4);
RTC_DS3231 rtc;
DHT dht(DHT_PIN, DHT_TYPE);
MFRC522 rfid(RFID_SS_PIN, RFID_RST_PIN);

// ------------------------- NTP / RTC SENKRON -------------------------
const long GMT_OFFSET_SEC = 3 * 3600;   // Turkiye UTC+3
const int  DST_OFFSET_SEC = 0;
const unsigned long NTP_RESYNC_MS = 6UL * 60UL * 60UL * 1000UL;
bool ntpStarted = false;
bool ntpSyncedOnce = false;
unsigned long lastNtpSync = 0;
unsigned long lastNtpAttempt = 0;

WiFiServer tcpServer(8080);
WiFiClient appClient;

// ------------------------- ISINMA / DEBOUNCE AYARLARI -------------------------
const unsigned long GAS_WARMUP_MS          = 60UL * 1000UL;
// Esik asildiginda kac ms kesintisiz yuksek okunursa alarm verilsin.
// Eski kod 3 x 200 ms = 600 ms bekliyordu; ortalama bir yangin dumani
// saniyeler icinde yukseldigi icin 150 ms yeterli ve guvenli.
const unsigned long GAS_CONFIRM_MS         = 150;
// Hizli yukselis (duman patlamasi) algilama: son 1.2 s icinde 600 ADC artis.
// Esik 4000'e ulasmadan da ortalama bir yangini yakalar.
const int           GAS_RISE_BUF_SIZE      = 24;    // 24 x 50 ms = 1.2 s
const unsigned long GAS_RISE_SAMPLE_MS     = 50;
const int           GAS_RISE_DELTA         = 600;
const int           GAS_RISE_FLOOR         = 1000;
unsigned long bootTime = 0;
unsigned long gasAboveSince = 0;
unsigned long lastGasRiseSample = 0;
int gasRiseBuf[GAS_RISE_BUF_SIZE];
int gasRiseIdx = 0;

// ------------------------- HTTP ZAMANLAMASI -------------------------
unsigned long lastTelemetrySend = 0;
unsigned long lastCommandPoll   = 0;
volatile bool serverOnline = false;   // HTTP gorevinden ana donguye

// ------------------------- ARKA PLAN AG GOREVI -------------------------
// Ag islemleri (TLS el sikisma, POST/GET) artik ana dongude calismaz.
// Boylece saat/sayac ve LCD 3 saniyelik atlamalar yapmaz.
struct NetMsg {
  char text[192];
};
QueueHandle_t outQueue = nullptr;   // gonderilecek payload'lar
QueueHandle_t cmdQueue = nullptr;   // sunucudan gelen komutlar

unsigned long buzzerOffAt = 0;      // buzzer_test icin bloklamayan zamanlayici
bool wifiConnecting = false;        // Wi-Fi baglanti durum makinesi
unsigned long wifiConnectStart = 0;

// Sunucudan gelen "kapat" komutunun mutlak bitis zamani (epoch ms).
// 0 ise cihaz kendi SILENCE_WAIT_MS suresini kullanir.
volatile unsigned long long pendingSilenceUntilMs = 0;

// ------------------------- YETKILI RFID KART -------------------------
byte authorizedUID[4] = {0x21, 0xAE, 0x4F, 0x05};

// ------------------------- DURUM MAKINESI -------------------------
enum SystemState {
  STATE_NORMAL,
  STATE_ALARM,
  STATE_COUNTDOWN,
  STATE_WAIT_CLEAR
};

SystemState currentState = STATE_NORMAL;

unsigned long lastDhtRead       = 0;
unsigned long lastLcdRefresh    = 0;
unsigned long lastGasClearCheck = 0;
unsigned long silenceStartTime  = 0;

float lastTemp = NAN;
float lastHum  = NAN;
int   lastGasValue = 0;

bool rtcOk = false;

String pendingSSID = "";
String pendingPassword = "";

// ------------------------- NVS / ESLESTIRME DURUMU -------------------------
Preferences prefs;

String storeKey   = "";      // NVS: device_key (fabrika kimligi)
String storeToken = "";      // NVS: device_token
String storeSsid  = "";      // NVS: ev Wi-Fi adi
String storePass  = "";      // NVS: ev Wi-Fi sifresi
String pairCode   = "";      // NVS: 6 haneli eslestirme kodu
String storeDevPass = "";    // NVS: 8 haneli cihaz sifresi (LCD'de yazar)

bool paired = false;         // key + token NVS'te var mi
bool pairingOpen = false;    // su an key/token yazilabilir mi
unsigned long pairingOpenedAt = 0;
unsigned long pairingWindowLen = 0;
unsigned long pairingScreenUntil = 0;

// Wi-Fi gibi eslestirme: kart sahipsizken sifresini LCD'de gosterir,
// uygulama sunucudaki kesif listesinden cihazi secip sifreyi girer.
volatile bool claimed = false;              // cihaz bir hesaba bagli mi
volatile bool claimedFromServer = false;    // sunucunun son bildirdigi durum
volatile bool claimStateKnown = false;      // sunucudan en az bir cevap geldi mi
volatile bool registerNow = true;           // hemen /device/register at

// Seri komut tamponu (bloklamayan okuma)
String serialBuf = "";
unsigned long lastSerialCharAt = 0;

// ------------------------- PROTOTIPLER -------------------------
String apSsid();
String apPassword();
String makePairCode();
String makeDevicePass();
String makeFactoryKey();
String makeFactoryToken();
void loadSettings();
String deviceKeyStr();
String deviceTokenStr();
String devicePassStr();
void openPairing(unsigned long lenMs);
bool pairingAllowed();
void respondLocal(String msg, bool fromApp);
void lcdLine(uint8_t row, const String& text);
void drawPairingScreen();
void maybeReconnectWifi();
void syncRtcFromNtpIfDue();
void handleAppConnection();
void handleSerialCommands();
void readDhtIfDue();
void handleRFID();
void checkGasAndMaybeAlarm();
void resetGasDetection();
void triggerAlarm(const char* reason);
void silenceAlarm(const char* source);
void updateCountdown();
void checkIfGasCleared();
void refreshLcdIfDue();
void drawNormalScreen();
void drawAlarmScreen();
void drawCountdownScreen();
void printTwoDigits(int val);
void notifyApp(const char* msg);
void processCommand(String cmd, bool fromApp);
void respond(String msg, bool fromApp);
String stateToString(SystemState s);
void connectToWifi(String ssid, String pass);
void connectToCloud();
bool isAuthorizedCard();
void publishTelemetryIfDue();
bool httpSendPayload(const String& payload);
void pollServerCommand();

// --- Yeni, bloklamayan ag fonksiyonlari ---
void netTask(void* pv);
void doHttpPost(const String& payload);
void doHttpPoll();
void doHttpRegister();
void serviceClaimState();
void drainServerCommands();
void serviceWifiConnect();
void beginWifiConnect(const String& ssid, const String& pass);
void serviceBuzzer();
unsigned long long epochMsNow();
int countdownRemainingSec();

// ==========================================================================
//  ESLESTIRME / NVS YARDIMCILARI
// ==========================================================================
// AP adi: FireEye-XXXX  (cihaza ozel RASTGELE kimlik, MAC'ten turetilmez)
// Boylece kart donanim olarak (MAC son byte'lari) ifsa olmaz.
String identitySuffix() {
  String id = prefs.getString("uid", "");
  if (id.length() != 4) {
    char buf[8];
    snprintf(buf, sizeof(buf), "%04X", (unsigned)(esp_random() & 0xFFFFUL));
    id = String(buf);
    prefs.putString("uid", id);
  }
  return id;
}

String apSsid() {
  return "FireEye-" + identitySuffix();
}

// AP sifresi: FE + 8 rastgele hex (MAC'ten bagimsiz, NVS'de kalici)
String apPassword() {
  String p = prefs.getString("appass", "");
  if (p.length() != 10) {
    char buf[16];
    snprintf(buf, sizeof(buf), "FE%08X", (unsigned)esp_random());
    p = String(buf);
    prefs.putString("appass", p);
  }
  return p;
}

String makePairCode() {
  char buf[8];
  snprintf(buf, sizeof(buf), "%06u", (unsigned)(esp_random() % 1000000UL));
  return String(buf);
}

// Cihaz sifresi: 32 karakterlik karisik alfabeden 8 karakter.
// Wi-Fi sifresi gibi yazilir; LCD'de 4+4 olarak gosterilir.
String makeDevicePass() {
  const char* alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  String s = "";
  for (int i = 0; i < 8; i++) {
    s += alphabet[esp_random() % 32];
  }
  return s;
}

String makeFactoryKey() {
  char buf[24];
  snprintf(buf, sizeof(buf), "fireeye-%06X", (unsigned)(esp_random() & 0xFFFFFFUL));
  return String(buf);
}

String makeFactoryToken() {
  char buf[40];
  snprintf(buf, sizeof(buf), "fe_%08X%08X%08X%08X",
           (unsigned)esp_random(), (unsigned)esp_random(),
           (unsigned)esp_random(), (unsigned)esp_random());
  return String(buf);
}

void loadSettings() {
  prefs.begin("fireeye", false);

  // TEK SEFERLIK: NVS'de kayitli eski cihaz kimligini sil.
  // Boylece kart asagida tanimli DEFAULT_DEVICE_KEY/TOKEN ile yeni bir cihaz
  // olarak acilir. Islem bir kez calisir; sonra "idReset" bayragi kalici olur.
  if (!prefs.getBool("idReset3", false)) {
    prefs.putString("key", "");
    prefs.putString("token", "");
    prefs.putString("pair", "");
    prefs.putString("uid", "");      // AP adi rastgele yeniden uretilsin
    prefs.putString("appass", "");   // AP sifresi rastgele yeniden uretilsin
    prefs.putBool("idReset3", true);
    Serial.println("[KIMLIK] Eski eslesme + MAC izleri silindi, yeni rastgele kimlik.");
  }

  storeKey   = prefs.getString("key", "");
  storeToken = prefs.getString("token", "");
  storeSsid  = prefs.getString("ssid", "");
  storePass  = prefs.getString("pass", "");
  storeDevPass = prefs.getString("fpass", "");

  // Cihaz sifresi yoksa uret (LCD'de gosterilir, uygulamada bu sifre girilir).
  if (storeDevPass.length() != 8) {
    storeDevPass = makeDevicePass();
    prefs.putString("fpass", storeDevPass);
  }

  // Fabrika kimligi yoksa kart kendisi uretir. Boylece kullanici key/token
  // kopyalamaz; kart kendini sunucuya sahipsiz cihaz olarak kaydeder.
  bool hadIdentity = (storeKey.length() > 0 && storeToken.length() > 0);
  if (!hadIdentity) {
    storeKey = makeFactoryKey();
    storeToken = makeFactoryToken();
    prefs.putString("key", storeKey);
    prefs.putString("token", storeToken);
    prefs.putBool("claimed", false);
    claimed = false;
    Serial.println("[KIMLIK] Yeni fabrika kimligi uretildi.");
  }

  paired = (storeKey.length() > 0 && storeToken.length() > 0);
  // Eski firmware'den gelen kayitli kimlik buyuk olasilikla bir hesaba baglidir;
  // yeni uretilen kimlik ise sahipsiz baslar.
  claimed = prefs.getBool("claimed", hadIdentity);

  pairCode = prefs.getString("pair", "");
  if (pairCode.length() != 6) {
    pairCode = makePairCode();
    prefs.putString("pair", pairCode);
  }

  Serial.print("[KIMLIK] key=");
  Serial.print(storeKey);
  Serial.print("  cihaz sifresi=");
  Serial.print(storeDevPass);
  Serial.print("  durum=");
  Serial.println(claimed ? "HESABA BAGLI" : "SAHIPSIZ");
}

String deviceKeyStr() {
  return storeKey.length() ? storeKey : String(DEFAULT_DEVICE_KEY);
}

String deviceTokenStr() {
  return storeToken.length() ? storeToken : String(DEFAULT_DEVICE_TOKEN);
}

String devicePassStr() {
  return storeDevPass.length() ? storeDevPass : String("--------");
}

void openPairing(unsigned long lenMs) {
  pairingOpen = true;
  pairingOpenedAt = millis();
  pairingWindowLen = lenMs;
  pairingScreenUntil = millis() + PAIRING_SCREEN_MS;
}

bool pairingAllowed() {
  if (!pairingOpen) return false;
  if (millis() - pairingOpenedAt > pairingWindowLen) {
    pairingOpen = false;
    return false;
  }
  return true;
}

// ==========================================================================
//  HTTP YARDIMCILARI
// ==========================================================================
String jsonEscape(const String& s) {
  String out;
  out.reserve(s.length() + 8);
  for (size_t i = 0; i < s.length(); i++) {
    char c = s[i];
    if (c == '"' || c == '\\') { out += '\\'; out += c; }
    else if (c == '\n' || c == '\r') out += ' ';
    else out += c;
  }
  return out;
}

String fmtF(float v, int digits) {
  if (isnan(v) || isinf(v)) return "--";
  return String(v, digits);
}

// ---------------------------------------------------------------------------
//  NON-BLOCKING AG KATMANI
//  httpSendPayload artik sadece kuyruga birakir (aninda doner).
//  Gercek POST/GET isini netTask() yapar; ana dongu hicbir zaman beklemez.
// ---------------------------------------------------------------------------
bool httpSendPayload(const String& payload) {
  if (WiFi.status() != WL_CONNECTED) {
    serverOnline = false;
    return false;
  }
  if (!outQueue) return false;

  NetMsg m;
  payload.toCharArray(m.text, sizeof(m.text));
  // Kuyruk doluysa en eski mesaji at, yenisini yaz (telemetri birikmesin).
  if (xQueueSend(outQueue, &m, 0) != pdTRUE) {
    NetMsg drop;
    xQueueReceive(outQueue, &drop, 0);
    xQueueSend(outQueue, &m, 0);
  }
  return true;
}

// Kuyruktaki tek bir payload'i sunucuya gonderir (netTask icinde calisir).
void doHttpPost(const String& payload) {
  if (WiFi.status() != WL_CONNECTED) {
    serverOnline = false;
    return;
  }

  String body = "{\"device_key\":\"" + deviceKeyStr() +
                "\",\"payload\":\"" + jsonEscape(payload) + "\"}";

  WiFiClientSecure client;
  client.setInsecure();

  HTTPClient http;
  http.setTimeout(HTTP_TIMEOUT_MS);
  if (!http.begin(client, String(WORKER_BASE) + "/device/report")) return;
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Token", deviceTokenStr());

  int code = http.POST(body);
  String cevap = http.getString();
  http.end();

  serverOnline = (code == 200);
  int ci = cevap.indexOf("\"claimed\":");
  if (ci >= 0) {
    claimedFromServer = (cevap.substring(ci + 10, ci + 14) == "true");
    claimStateKnown = true;
  }
  if (code != 200) {
    Serial.print("[HTTP] HATA ");
    Serial.print(code);
    Serial.print(" : ");
    Serial.println(cevap);
  }
}

// Kartin fabrika kimligini + cihaz sifresini sunucuya bildirir.
// Sunucu "claimed" dondurur: false ise cihaz sahipsizdir ve uygulamada listelenir.
void doHttpRegister() {
  if (WiFi.status() != WL_CONNECTED) return;

  String body = "{\"device_key\":\"" + jsonEscape(deviceKeyStr()) +
                "\",\"token\":\"" + jsonEscape(deviceTokenStr()) +
                "\",\"pairing_password\":\"" + jsonEscape(devicePassStr()) +
                "\",\"name\":\"FireEye Cihaz\\u0131\",\"model\":\"Deneyap Kart\"}";

  WiFiClientSecure client;
  client.setInsecure();

  HTTPClient http;
  http.setTimeout(HTTP_TIMEOUT_MS);
  if (!http.begin(client, String(WORKER_BASE) + "/device/register")) return;
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Token", deviceTokenStr());

  int code = http.POST(body);
  String cevap = http.getString();
  http.end();

  if (code == 200) {
    int ci = cevap.indexOf("\"claimed\":");
    if (ci >= 0) {
      claimedFromServer = (cevap.substring(ci + 10, ci + 14) == "true");
      claimStateKnown = true;
    }
    Serial.print("[KAYIT] Sunucu: ");
    Serial.println(cevap);
  } else {
    Serial.print("[KAYIT] HATA ");
    Serial.print(code);
    Serial.print(" : ");
    Serial.println(cevap);
  }
}

// Panelden kuyruga birakilan komutu okur (netTask icinde calisir).
void doHttpPoll() {
  if (WiFi.status() != WL_CONNECTED) return;

  String url = String(WORKER_BASE) + "/device/command?device_key=" + deviceKeyStr();

  WiFiClientSecure client;
  client.setInsecure();

  HTTPClient http;
  http.setTimeout(HTTP_TIMEOUT_MS);
  if (!http.begin(client, url)) return;
  http.addHeader("X-Device-Token", deviceTokenStr());

  int code = http.GET();
  String body = http.getString();
  http.end();

  if (code != 200) return;

  int ci = body.indexOf("\"claimed\":");
  if (ci >= 0) {
    claimedFromServer = (body.substring(ci + 10, ci + 14) == "true");
    claimStateKnown = true;
  }

  // {"command":"kapat",...}  ya da  {"command":null,"silenceUntil":...}
  int i = body.indexOf("\"command\":");
  if (i < 0) return;

  int p = i + 10;                      // ':' den sonraki ilk karakter
  while (p < (int)body.length() && (body[p] == ' ' || body[p] == '\t')) p++;

  // Dikkat: "null" durumunda sonraki anahtar ("silenceUntil") komut sanilmasin.
  if (body.startsWith("null", p)) return;   // komut yok
  if (p >= (int)body.length() || body[p] != '"') return;

  int q1 = p;
  int q2 = body.indexOf('"', q1 + 1);
  if (q2 < 0) return;

  String cmd = body.substring(q1 + 1, q2);
  cmd.trim();
  if (cmd.length() == 0) return;

  Serial.print("Panelden komut alindi: ");
  Serial.println(cmd);

  // Sunucu "kapat" ile birlikte mutlak bitis zamanini da dondurur.
  pendingSilenceUntilMs = 0;
  int su = body.indexOf("\"silenceUntil\":");
  if (su >= 0) {
    int p = su + 15;
    while (p < (int)body.length() && (body[p] == ' ' || body[p] == '\t')) p++;
    unsigned long long val = 0;
    while (p < (int)body.length() && body[p] >= '0' && body[p] <= '9') {
      val = val * 10ULL + (unsigned long long)(body[p] - '0');
      p++;
    }
    if (val > 1000000000000ULL) pendingSilenceUntilMs = val;
  }
  // Bitis zamani yalnizca "kapat" komutuyla anlamlidir.
  if (!(cmd.equalsIgnoreCase("kapat") || cmd.equalsIgnoreCase("alarm_kapat"))) {
    pendingSilenceUntilMs = 0;
  }

  // Komutu ana dongu islesin (LCD/serial/restart hep ana dongude kalsin).
  NetMsg m;
  cmd.toCharArray(m.text, sizeof(m.text));
  if (cmdQueue) xQueueSend(cmdQueue, &m, 0);
}

// Ana dongude calisir: arka plandan gelen komutlari uygular.
void drainServerCommands() {
  if (!cmdQueue) return;
  NetMsg m;
  while (xQueueReceive(cmdQueue, &m, 0) == pdTRUE) {
    processCommand(String(m.text), true);
  }
}

// Arka plan gorevi: kuyruktan payload alir, gonderir; komutlari yoklar.
void netTask(void* pv) {
  (void)pv;
  unsigned long lastPoll = 0;
  unsigned long lastRegister = 0;

  for (;;) {
    NetMsg m;
    // 20 ms bekle: bossa hemen komut yoklamaya gec.
    if (outQueue && xQueueReceive(outQueue, &m, pdMS_TO_TICKS(20)) == pdTRUE) {
      doHttpPost(String(m.text));
    }

    unsigned long now = millis();

    // Acilista hemen, sonra 60 sn'de bir kayit bildirimi.
    if (registerNow || lastRegister == 0 || now - lastRegister >= 60000UL) {
      registerNow = false;
      lastRegister = now;
      doHttpRegister();
    }

    if (now - lastPoll >= COMMAND_POLL_MS) {
      lastPoll = now;
      doHttpPoll();
    }

    vTaskDelay(pdMS_TO_TICKS(10));
  }
}

// Sunucunun bildirdigi sahiplenme durumunu NVS'e isler (ana dongude).
void serviceClaimState() {
  if (!claimStateKnown) return;
  if (claimedFromServer == claimed) return;
  claimed = claimedFromServer;
  prefs.putBool("claimed", claimed);
  if (claimed) {
    Serial.println("[KAYIT] Cihaz bir hesaba baglandi. Normal ekrana geciliyor.");
  } else {
    Serial.println("[KAYIT] Cihaz sahipsiz. LCD'de cihaz sifresi gosteriliyor.");
    pairingScreenUntil = millis() + PAIRING_SCREEN_MS;
  }
}

// ==========================================================================
void setup() {
  Serial.begin(115200);
  delay(500);
  Serial.println("\n=== FireEye baslatiliyor (HTTP) ===");
  Serial.printf("Reset sebebi: %d\n", (int)esp_reset_reason());
  Serial.printf("SS=%d RST=%d SCK=%d MISO=%d MOSI=%d DHT=%d BUZ=%d\n",
                RFID_SS_PIN, RFID_RST_PIN, RFID_SCK_PIN, RFID_MISO_PIN,
                RFID_MOSI_PIN, DHT_PIN, BUZZER_PIN);

  if (String(DEFAULT_DEVICE_KEY).indexOf("BURAYA") >= 0)   Serial.println("!! DEFAULT_DEVICE_KEY doldurulmadi (sorun degil, eslestirme ile yazilir)");
  if (String(DEFAULT_DEVICE_TOKEN).indexOf("BURAYA") >= 0) Serial.println("!! DEFAULT_DEVICE_TOKEN doldurulmadi (sorun degil, eslestirme ile yazilir)");

  loadSettings();
  Serial.print("Kayitli ayar: ");
  Serial.print(paired ? "ESLESMIS" : "ESLESMEMIS");
  Serial.print("  key=");
  Serial.print(storeKey.length() ? storeKey : "(yok)");
  Serial.print("  ev Wi-Fi=");
  Serial.println(storeSsid.length() ? storeSsid : "(yok)");

  // --- Arka plan ag gorevi: LCD/saat bundan sonra asla ag beklemez ---
  outQueue = xQueueCreate(8, sizeof(NetMsg));
  cmdQueue = xQueueCreate(8, sizeof(NetMsg));
  if (outQueue && cmdQueue) {
    // 8 KB yigin: TLS el sikismasi icin rahat.
    xTaskCreate(netTask, "fireeye_net", 8192, nullptr, 1, nullptr);
    Serial.println("[NET] Arka plan ag gorevi basladi");
  } else {
    Serial.println("[NET] HATA: kuyruk olusturulamadi!");
  }

  // 1. I2C
  Wire.begin();
  Wire.setTimeOut(1000);

  // 2. SPI
  SPI.begin(RFID_SCK_PIN, RFID_MISO_PIN, RFID_MOSI_PIN, RFID_SS_PIN);
  Serial.println("[1/8] I2C ve SPI veriyollari hazir");

  // --- LCD ---
  lcd.init();
  lcd.backlight();
  lcd.setCursor(0, 0);
  lcd.print("FireEye baslatiliyor");
  Serial.println("[2/8] LCD hazir");

  // --- RTC ---
  rtcOk = rtc.begin();
  if (!rtcOk) {
    Serial.println("[3/8] RTC bulunamadi -> saat NTP/internetten alinacak");
  } else {
    Serial.println("[3/8] RTC hazir (NTP ile senkron tutulacak)");
  }

  // --- DHT11 ---
  dht.begin();
  Serial.println("[4/8] DHT hazir");

  // --- RFID ---
  rfid.PCD_Init();
  delay(50);

  byte rfidVersion = rfid.PCD_ReadRegister(rfid.VersionReg);
  Serial.print("[5/8] RFID Modul Surumu: 0x");
  Serial.println(rfidVersion, HEX);
  if (rfidVersion == 0x00 || rfidVersion == 0xFF) {
    Serial.println("   --> UYARI: RFID modulu algilanamadi! Kablolari kontrol et.");
  } else {
    Serial.println("   --> RFID Basariyla Algilandi!");
  }

  // --- Buzzer ---
  pinMode(BUZZER_PIN, OUTPUT);
  digitalWrite(BUZZER_PIN, LOW);
  Serial.println("[6/8] Buzzer hazir");

  // --- Wi-Fi AP (uygulama baglanacak) ---
  WiFi.mode(WIFI_AP_STA);
  String apName = apSsid();
  String apPass = apPassword();
  WiFi.softAP(apName.c_str(), apPass.c_str());
  tcpServer.begin();
  Serial.println("[7/8] Wi-Fi AP hazir");
  Serial.print("      AP adi : "); Serial.println(apName);
  Serial.print("      AP sifre: "); Serial.println(apPass);
  Serial.print("      AP IP  : "); Serial.println(WiFi.softAPIP());
  Serial.print("      Eslesme kodu: "); Serial.println(pairCode);
  Serial.println(paired ? "      Durum  : eslesmis" : "      Durum  : ESLESMEMIS (uygulamadan eslestir)");

  // --- HTTP sunucu hazir ---
  Serial.print("[8/8] HTTP istemci hazir, cihaz: ");
  Serial.println(deviceKeyStr());

  bootTime = millis();
  resetGasDetection();

  // Eslestirme penceresi: kart acildiktan sonra 10 dk key/token yazilabilir
  openPairing(PAIRING_BOOT_WINDOW_MS);

  // Kayitli ev Wi-Fi'si varsa otomatik baglan
  if (storeSsid.length() > 0) {
    connectToWifi(storeSsid, storePass);
  }

  Serial.println("=== Kurulum tamamlandi, ana dongu basliyor ===");

  delay(300);
  lcd.clear();
}

// ==========================================================================
// 3 ornek alip ortadaki degeri dondurur: tek karelik ADC sicramalarini eler,
// gercek duman yukselisini ise geciktirmez (ornekler ayni dongude alinir).
int readGasMedian() {
  int a = analogRead(MQ2_PIN);
  int b = analogRead(MQ2_PIN);
  int c = analogRead(MQ2_PIN);
  if (a > b) { int t = a; a = b; b = t; }
  if (b > c) { int t = b; b = c; c = t; }
  if (a > b) { int t = a; a = b; b = t; }
  return b;
}

// Gaz algilama durumunu sifirlar (alarm sonrasi / gaz temizlendiginde).
void resetGasDetection() {
  gasAboveSince = 0;
  lastGasRiseSample = millis();
  gasRiseIdx = 0;
  // Tamponu mevcut degerle doldur: 0'lar sahte "yukselis" uretmesin.
  // Boot'ta henuz okuma yoksa 4095 ile doldur; ilk 1.2 s yanlis alarm olmaz.
  int seed = (lastGasValue > 0) ? lastGasValue : 4095;
  for (int i = 0; i < GAS_RISE_BUF_SIZE; i++) gasRiseBuf[i] = seed;
}

void loop() {
  handleAppConnection();
  handleSerialCommands();
  drainServerCommands();     // arka plandan gelen panel komutlari
  serviceClaimState();       // sunucunun sahiplenme bildirimini uygula
  serviceBuzzer();           // buzzer_test'i bloklamadan kapat

  serviceWifiConnect();      // Wi-Fi baglantisini beklemeden yurut
  maybeReconnectWifi();

  lastGasValue = readGasMedian();
  readDhtIfDue();

  // --- Sunucu isleri: sadece kuyruga birakilir, bekleme yok ---
  if (WiFi.status() == WL_CONNECTED) {
    publishTelemetryIfDue();
  }

  handleRFID();
  syncRtcFromNtpIfDue();

  switch (currentState) {
    case STATE_NORMAL:
      checkGasAndMaybeAlarm();
      break;
    case STATE_ALARM:
      digitalWrite(BUZZER_PIN, HIGH);
      break;
    case STATE_COUNTDOWN:
      updateCountdown();
      break;
    case STATE_WAIT_CLEAR:
      checkIfGasCleared();
      break;
  }

  refreshLcdIfDue();
}

// ==========================================================================
void readDhtIfDue() {
  unsigned long now = millis();
  if (now - lastDhtRead < DHT_READ_INTERVAL_MS) return;
  lastDhtRead = now;

  float h = dht.readHumidity();
  float t = dht.readTemperature();
  if (!isnan(h) && !isnan(t)) {
    lastTemp = t;
    lastHum = h;
  }

  if (appClient && appClient.connected()) {
    appClient.print("SICAKLIK:");
    appClient.println(lastTemp, 1);
    appClient.print("NEM:");
    appClient.println(lastHum, 1);
  }
}

void checkGasAndMaybeAlarm() {
  unsigned long now = millis();
  int g = lastGasValue;

  // 1) Mutlak esik: GAS_THRESHOLD'i GAS_CONFIRM_MS boyunca kesintisiz asarsa alarm.
  if (g >= GAS_THRESHOLD) {
    if (gasAboveSince == 0) gasAboveSince = now ? now : 1;
    if (now - gasAboveSince >= GAS_CONFIRM_MS) {
      triggerAlarm("ESIK");
      return;
    }
  } else {
    gasAboveSince = 0;
  }

  // 2) Hizli yukselis: son 1.2 s'nin en dusuk degerine gore 600+ ADC artis.
  //    Boylece esik 4000'e ulasmadan da ortalama bir yanginin duman
  //    patlamasi aninda yakalanir; pencere sinirinda kacmaz.
  if (now - lastGasRiseSample >= GAS_RISE_SAMPLE_MS) {
    lastGasRiseSample = now;
    gasRiseBuf[gasRiseIdx] = g;
    gasRiseIdx = (gasRiseIdx + 1) % GAS_RISE_BUF_SIZE;
  }
  int low = 4095;
  for (int i = 0; i < GAS_RISE_BUF_SIZE; i++) {
    if (gasRiseBuf[i] < low) low = gasRiseBuf[i];
  }
  if (g >= GAS_RISE_FLOOR && (g - low) >= GAS_RISE_DELTA) {
    triggerAlarm("HIZLI_ARTIS");
    return;
  }
}

void triggerAlarm(const char* reason) {
  currentState = STATE_ALARM;
  Serial.print("ALARM: ");
  Serial.print(reason);
  Serial.print("  Gaz: ");
  Serial.println(lastGasValue);
  resetGasDetection();
  // Alarmi buluta/telefona gecikmeden ulastir: bir sonraki dongude
  // telemetri hemen gonderilir (5 sn'lik periyodu beklemez).
  lastTelemetrySend = 0;
  notifyApp("ALARM:GAZ");
}

void silenceAlarm(const char* source) {
  // ALARM: alarmi sustur, sayaci baslat.
  // GERI_SAYIM: panelden tekrar basildiysa sayaci sunucunun yeni bitis zamanina gore yenile.
  // WAIT_CLEAR (gaz hala yuksek): alarm tekrar calmadan once sayaci yeniden baslat.
  // Once yalnizca STATE_ALARM kabul ediliyordu; bu yuzden "Alarmi Sustur" bazi
  // durumlarda sessizce yok sayiliyordu.
  if (currentState != STATE_ALARM && currentState != STATE_COUNTDOWN && currentState != STATE_WAIT_CLEAR) return;

  // Mutlak bitis zamani (epoch ms) varsa onu kullan -> ekran + telefon + panel ayni ana sayar.
  unsigned long long untilMs = pendingSilenceUntilMs;
  pendingSilenceUntilMs = 0;

  digitalWrite(BUZZER_PIN, LOW);
  currentState = STATE_COUNTDOWN;

  unsigned long remainingMs = SILENCE_WAIT_MS;
  unsigned long long nowEpoch = epochMsNow();
  if (untilMs > 0 && nowEpoch > 0) {
    long long diff = (long long)untilMs - (long long)nowEpoch;
    if (diff > 0 && diff <= (long long)SILENCE_WAIT_MS + 5000LL) {
      remainingMs = (unsigned long)diff;
    }
  }
  silenceStartTime = millis() - (SILENCE_WAIT_MS - remainingMs);

  String msg = "ALARM_SUSTURULDU;KALAN=" + String((remainingMs + 999UL) / 1000UL);
  if (nowEpoch > 0) {
    msg += ";UNTIL=" + String(nowEpoch + remainingMs);
  }

  Serial.print("Alarm susturuldu, kaynak: ");
  Serial.print(source);
  Serial.print("  kalan(sn): ");
  Serial.println((remainingMs + 999UL) / 1000UL);
  notifyApp(msg.c_str());
}

int countdownRemainingSec() {
  long remainingMs = (long)SILENCE_WAIT_MS - (long)(millis() - silenceStartTime);
  if (remainingMs < 0) remainingMs = 0;
  return (int)((remainingMs + 999) / 1000);
}

// NTP'den gelen sistem saatini epoch ms olarak verir; saat yoksa 0.
// RTC yoksa sistem saati (NTP) kullanilir; RTC varsa ve gecerliyse o kullanilir.
unsigned long long epochMsNow() {
  time_t t = time(nullptr);
  if (t >= 1600000000) return (unsigned long long)t * 1000ULL;   // NTP (UTC epoch)

  if (rtcOk) {
    DateTime r = rtc.now();
    if (r.year() >= 2024) {
      // RTC yerel saat tutuyor (NTP senkronunda getLocalTime ile yaziliyor).
      long long utc = (long long)r.unixtime() - (long long)GMT_OFFSET_SEC;
      return (unsigned long long)utc * 1000ULL;
    }
  }
  return 0;
}

// LCD icin guncel saati sec: RTC varsa RTC, yoksa NTP/sistem saati.
// Saat hic yoksa false doner (ekranda --:-- gosterilir).
bool displayNow(DateTime &out) {
  if (rtcOk) {
    DateTime r = rtc.now();
    if (r.year() >= 2024) {
      out = r;
      return true;
    }
  }
  time_t t = time(nullptr);
  if (t < 1600000000) return false;
  struct tm lt;
  if (!localtime_r(&t, &lt)) return false;
  out = DateTime(lt.tm_year + 1900, lt.tm_mon + 1, lt.tm_mday,
                 lt.tm_hour, lt.tm_min, lt.tm_sec);
  return true;
}

void updateCountdown() {
  if (millis() - silenceStartTime >= SILENCE_WAIT_MS) {
    if (lastGasValue >= GAS_THRESHOLD) {
      currentState = STATE_WAIT_CLEAR;
      notifyApp("DURUM:GAZ_HALA_YUKSEK");
    } else {
      currentState = STATE_NORMAL;
      resetGasDetection();
      notifyApp("DURUM:NORMAL");
    }
  }
}

void checkIfGasCleared() {
  if (lastGasValue < (GAS_THRESHOLD - GAS_CLEAR_MARGIN)) {
    currentState = STATE_NORMAL;
    resetGasDetection();
    notifyApp("DURUM:NORMAL");
  } else {
    currentState = STATE_ALARM;
    notifyApp("DURUM:GAZ_HALA_YUKSEK");
  }
}

void handleRFID() {
  if (!rfid.PICC_IsNewCardPresent() || !rfid.PICC_ReadCardSerial()) {
    return;
  }

  Serial.print("Okunan kart UID:");
  for (byte i = 0; i < rfid.uid.size; i++) {
    Serial.print(rfid.uid.uidByte[i] < 0x10 ? " 0" : " ");
    Serial.print(rfid.uid.uidByte[i], HEX);
  }
  Serial.println();

  if (currentState == STATE_ALARM && isAuthorizedCard()) {
    silenceAlarm("RFID");
  }

  rfid.PICC_HaltA();
  rfid.PCD_StopCrypto1();
}

bool isAuthorizedCard() {
  if (rfid.uid.size != 4) return false;
  for (byte i = 0; i < 4; i++) {
    if (rfid.uid.uidByte[i] != authorizedUID[i]) return false;
  }
  return true;
}

void handleAppConnection() {
  if (!appClient || !appClient.connected()) {
    WiFiClient newClient = tcpServer.available();
    if (newClient) {
      appClient = newClient;
      Serial.println("Uygulama baglandi.");
    }
  }

  if (appClient && appClient.connected() && appClient.available()) {
    String line = appClient.readStringUntil('\n');
    line.trim();
    processCommand(line, true);
  }
}

void handleSerialCommands() {
  // Bloklamayan okuma: gelen her karakteri tamponlar, satir sonunda isler.
  while (Serial.available()) {
    char c = Serial.read();
    lastSerialCharAt = millis();

#if SERI_ECHO
    Serial.print("[SERI] alindi: '");
    Serial.print(c == '\r' ? 'R' : (c == '\n' ? 'N' : c));
    Serial.print("' (kod ");
    Serial.print((int)c);
    Serial.println(")");
#endif

    if (c == '\n' || c == '\r') {
      String line = serialBuf;
      serialBuf = "";
      line.trim();
      if (line.length() > 0) processCommand(line, false);
      continue;
    }

    if (serialBuf.length() < 90) serialBuf += c;
  }

  // Satir sonu hic gelmezse (bazi terminaller gondermez) sessizlikten sonra isle
  if (serialBuf.length() > 0 && millis() - lastSerialCharAt >= SERI_SATIR_BEKLEME_MS) {
    String line = serialBuf;
    serialBuf = "";
    line.trim();
    if (line.length() > 0) processCommand(line, false);
  }
}

// Serial + uygulama + sunucu (HTTP) uzerinden duyuru
void notifyApp(const char* msg) {
  Serial.println(msg);
  if (appClient && appClient.connected()) {
    appClient.println(msg);
  }
  httpSendPayload(String(msg));
}

void processCommand(String cmd, bool fromApp) {
  if (cmd.length() == 0) return;

  // ---------------- ESLESTIRME KOMUTLARI ----------------
  if (cmd.startsWith("esle:")) {
    String code = cmd.substring(5);
    code.trim();
    if (code == pairCode) {
      openPairing(PAIRING_CODE_WINDOW_MS);
      respondLocal("ESLEME:KOD_OK", fromApp);
    } else {
      respondLocal("ESLEME:KOD_HATA", fromApp);
    }
    return;
  }

  if (cmd.startsWith("key:")) {
    if (!pairingAllowed()) { respondLocal("ESLEME:KAPALI", fromApp); return; }
    String k = cmd.substring(4);
    k.trim();
    if (k.length() < 3) { respondLocal("ESLEME:KEY_HATA", fromApp); return; }
    storeKey = k;
    prefs.putString("key", k);
    paired = (storeKey.length() > 0 && storeToken.length() > 0);
    claimStateKnown = false;
    registerNow = true;
    lastTelemetrySend = 0;
    lastCommandPoll = 0;
    respondLocal("ESLEME:KEY_OK", fromApp);
    return;
  }

  if (cmd.startsWith("token:")) {
    if (!pairingAllowed()) { respondLocal("ESLEME:KAPALI", fromApp); return; }
    String t = cmd.substring(6);
    t.trim();
    if (t.length() < 10) { respondLocal("ESLEME:TOKEN_HATA", fromApp); return; }
    storeToken = t;
    prefs.putString("token", t);
    paired = (storeKey.length() > 0 && storeToken.length() > 0);
    pairingOpen = false;          // eslestirme bitti, pencereyi kapat
    claimStateKnown = false;
    registerNow = true;
    lastTelemetrySend = 0;
    lastCommandPoll = 0;
    respondLocal("ESLEME:TOKEN_OK", fromApp);
    return;
  }

  if (cmd.equalsIgnoreCase("yardim")) {
    Serial.println("--- KOMUTLAR ---");
    Serial.println("  eslekod            : eslestirme kodunu yazar");
    Serial.println("  cihazsifre         : LCD'deki cihaz sifresini yazar");
    Serial.println("  fabrika            : yeni kimlik + sifre (Wi-Fi korunur)");
    Serial.println("  esle:<kod>         : eslestirme penceresini acar");
    Serial.println("  key:<device_key>   : cihaz anahtarini kaydeder");
    Serial.println("  token:<fe_...>     : token'i kaydeder");
    Serial.println("  ssid:<wifi adi>    : ev Wi-Fi adini kaydeder");
    Serial.println("  sifre:<wifi sifre> : sifreyi kaydeder ve baglanir");
    Serial.println("  durum / esik / esik:4000 / kapat / buzzer_test");
    Serial.println("  sunucu             : sunucu baglanti durumu");
    Serial.println("  sifirla            : NVS'i temizler ve resetler");
    Serial.println("----------------");
    return;
  }

  if (cmd.equalsIgnoreCase("eslekod")) {
    respondLocal("ESLEME:KOD=" + pairCode, fromApp);
    return;
  }

  if (cmd.equalsIgnoreCase("cihazsifre") || cmd.equalsIgnoreCase("cihazsifresi")) {
    respondLocal("CIHAZ:SIFRE=" + devicePassStr(), fromApp);
    return;
  }

  // Fabrika kimligini sifirlar ama ev Wi-Fi bilgilerini KORUR.
  // Kart yeni bir sahipsiz cihaz olarak acilir; uygulamada sifresiyle baglanir.
  if (cmd.equalsIgnoreCase("fabrika") || cmd.equalsIgnoreCase("fabrikasifirla")) {
    prefs.putString("key", "");
    prefs.putString("token", "");
    prefs.putString("fpass", "");
    prefs.putBool("claimed", false);
    prefs.putBool("idReset3", true);
    respondLocal("ESLEME:FABRIKA", fromApp);
    delay(300);
    ESP.restart();
    return;
  }

  if (cmd.equalsIgnoreCase("sifirla")) {
    prefs.clear();
    respondLocal("ESLEME:SIFIRLANDI", fromApp);
    delay(300);
    ESP.restart();
    return;
  }
  // ------------------------------------------------------

  if (cmd.startsWith("ssid:")) {
    pendingSSID = cmd.substring(5);
    pendingSSID.trim();
    storeSsid = pendingSSID;
    prefs.putString("ssid", storeSsid);
    Serial.println("SSID alindi: " + pendingSSID);

  } else if (cmd.startsWith("sifre:")) {
    pendingPassword = cmd.substring(6);
    pendingPassword.trim();
    storePass = pendingPassword;
    prefs.putString("pass", storePass);
    Serial.println("Sifre alindi, baglaniliyor...");
    connectToWifi(pendingSSID, pendingPassword);

  } else if (cmd.equalsIgnoreCase("sicaklik")) {
    if (isnan(lastTemp)) respond("SICAKLIK:--", fromApp);
    else respond("SICAKLIK:" + String(lastTemp, 1), fromApp);

  } else if (cmd.equalsIgnoreCase("nem")) {
    if (isnan(lastHum)) respond("NEM:--", fromApp);
    else respond("NEM:" + String(lastHum, 1), fromApp);

  } else if (cmd.equalsIgnoreCase("kapat") || cmd.equalsIgnoreCase("alarm_kapat")) {
    silenceAlarm(fromApp ? "UYGULAMA/PANEL" : "SERI");

  } else if (cmd.equalsIgnoreCase("durum")) {
    respond("DURUM:" + stateToString(currentState), fromApp);

  } else if (cmd.equalsIgnoreCase("buzzer_test")) {
    digitalWrite(BUZZER_PIN, HIGH);
    buzzerOffAt = millis() + 300;   // loop() 300 ms sonra kapatir
    respond("BUZZER:TEST_OK", fromApp);

  } else if (cmd.startsWith("esik:")) {
    int newThreshold = cmd.substring(5).toInt();
    if (newThreshold > 0 && newThreshold <= 4095) {
      GAS_THRESHOLD = newThreshold;
      Serial.print("Yeni gaz esigi: ");
      Serial.println(GAS_THRESHOLD);
      respond("ESIK:" + String(GAS_THRESHOLD), fromApp);
    } else {
      respond("ESIK:GECERSIZ_DEGER", fromApp);
    }

  } else if (cmd.equalsIgnoreCase("esik")) {
    respond("ESIK:" + String(GAS_THRESHOLD) + ";GAZ:" + String(lastGasValue), fromApp);

  } else if (cmd.equalsIgnoreCase("sunucu")) {
    respond("SUNUCU:" + String(serverOnline ? "BAGLI" : "KOPUK") +
            ";IP:" + WiFi.localIP().toString(), fromApp);

  } else {
    Serial.print("Bilinmeyen komut: ");
    Serial.println(cmd);
  }
}

void respond(String msg, bool fromApp) {
  Serial.println(msg);
  if (fromApp && appClient && appClient.connected()) {
    appClient.println(msg);
  }
  httpSendPayload(msg);
}

// Eslestirme cevaplari: sunucuya GONDERILMEZ (henuz gecerli token olmayabilir)
void respondLocal(String msg, bool fromApp) {
  Serial.println(msg);
  if (fromApp && appClient && appClient.connected()) {
    appClient.println(msg);
  }
  pairingScreenUntil = millis() + 5000;
}

// Ev Wi-Fi'si koparsa 30 sn'de bir yeniden dener (bloklamaz)
void maybeReconnectWifi() {
  static unsigned long lastTry = 0;
  if (WiFi.status() == WL_CONNECTED) return;
  if (storeSsid.length() == 0) return;
  if (wifiConnecting) return;
  if (millis() - lastTry < 30000UL) return;
  lastTry = millis();
  Serial.println("[WiFi] yeniden baglanma denemesi...");
  beginWifiConnect(storeSsid, storePass);
}

String stateToString(SystemState s) {
  switch (s) {
    case STATE_NORMAL:     return "NORMAL";
    case STATE_ALARM:      return "ALARM";
    case STATE_COUNTDOWN:  return "GERI_SAYIM";
    case STATE_WAIT_CLEAR: return "BEKLEME";
  }
  return "?";
}

// Sunucuya giden durum metni: gaz hala yuksekken panelde ALARM kalsin
String stateForServer() {
  if (currentState == STATE_ALARM || currentState == STATE_WAIT_CLEAR) return "ALARM";
  if (currentState == STATE_COUNTDOWN) return "GERI_SAYIM";
  return "NORMAL";
}

// Wi-Fi baglantisini baslatir (ANINDA doner, beklemez).
void beginWifiConnect(const String& ssid, const String& pass) {
  if (ssid.length() == 0) return;
  Serial.print("Wi-Fi'a baglaniliyor: ");
  Serial.println(ssid);
  WiFi.begin(ssid.c_str(), pass.c_str());
  wifiConnecting = true;
  wifiConnectStart = millis();
}

// Ana dongude cagrilir: baglanti sonucunu beklemeden kontrol eder.
void serviceWifiConnect() {
  if (!wifiConnecting) return;

  if (WiFi.status() == WL_CONNECTED) {
    wifiConnecting = false;
    Serial.println("Wi-Fi baglandi! IP: " + WiFi.localIP().toString());
    notifyApp("WIFI:BAGLANDI");
    connectToCloud();
    return;
  }

  if (millis() - wifiConnectStart >= 15000UL) {
    wifiConnecting = false;
    Serial.println("Wi-Fi baglanamadi, tekrar dene.");
    notifyApp("WIFI:HATA");
  }
}

// Eski isim korunuyor: artik bloklamaz, sadece baslatir.
void connectToWifi(String ssid, String pass) {
  beginWifiConnect(ssid, pass);
}

// buzzer_test icin bloklamayan kapatma.
void serviceBuzzer() {
  if (buzzerOffAt && (long)(millis() - buzzerOffAt) >= 0) {
    digitalWrite(BUZZER_PIN, LOW);
    buzzerOffAt = 0;
  }
}

// Wi-Fi gelince ilk telemetriyi hemen gonder
void connectToCloud() {
  lastTelemetrySend = 0;
  lastCommandPoll = 0;
  publishTelemetryIfDue();
}

void syncRtcFromNtpIfDue() {
  if (WiFi.status() != WL_CONNECTED) {
    ntpStarted = false;
    return;
  }

  unsigned long now = millis();

  if (!ntpStarted) {
    configTime(GMT_OFFSET_SEC, DST_OFFSET_SEC,
               "pool.ntp.org", "time.google.com", "time.windows.com");
    ntpStarted = true;
    lastNtpAttempt = 0;
  }

  bool due = !ntpSyncedOnce || (now - lastNtpSync >= NTP_RESYNC_MS);
  if (!due) return;
  if (now - lastNtpAttempt < 3000) return;
  lastNtpAttempt = now;

  struct tm t;
  if (!getLocalTime(&t, 20)) return;
  if (t.tm_year + 1900 < 2024) return;

  DateTime ntpTime(t.tm_year + 1900, t.tm_mon + 1, t.tm_mday,
                   t.tm_hour, t.tm_min, t.tm_sec);

  if (rtcOk) {
    long diff = (long)ntpTime.unixtime() - (long)rtc.now().unixtime();
    if (diff > 1 || diff < -1) {
      rtc.adjust(ntpTime);
      Serial.print("RTC NTP ile guncellendi, sapma(sn): ");
      Serial.println(diff);
      notifyApp("RTC:SENKRON");
    }
  }

  ntpSyncedOnce = true;
  lastNtpSync = now;
}

void publishTelemetryIfDue() {
  unsigned long now = millis();
  if (now - lastTelemetrySend < TELEMETRY_INTERVAL_MS) return;
  lastTelemetrySend = now;

  bool warmingUp = (now - bootTime < GAS_WARMUP_MS);

  String msg = "TELEMETRI;SICAKLIK=" + fmtF(lastTemp, 1) +
               ";NEM=" + fmtF(lastHum, 1) +
               ";GAZ=" + String(lastGasValue) +
               ";ESIK=" + String(GAS_THRESHOLD) +
               ";DURUM=" + stateForServer() +
               ";ISINIYOR=" + String(warmingUp ? 1 : 0);
  if (currentState == STATE_COUNTDOWN) {
    msg += ";KALAN=" + String(countdownRemainingSec());
    unsigned long long nowEpoch = epochMsNow();
    if (nowEpoch > 0) msg += ";UNTIL=" + String(nowEpoch + (unsigned long long)countdownRemainingSec() * 1000ULL);
  }
  httpSendPayload(msg);
}

void refreshLcdIfDue() {
  unsigned long now = millis();
  if (now - lastLcdRefresh < LCD_REFRESH_MS) return;
  lastLcdRefresh = now;

  // Eslestirilmediyse veya eslestirme ekrani suresi dolmadiysa onu goster
  if (!claimed || now < pairingScreenUntil) {
    drawPairingScreen();
    return;
  }

  if (currentState == STATE_ALARM) {
    drawAlarmScreen();
  } else if (currentState == STATE_COUNTDOWN) {
    drawCountdownScreen();
  } else {
    drawNormalScreen();
  }
}

void lcdLine(uint8_t row, const String& text) {
  lcd.setCursor(0, row);
  String t = text;
  while (t.length() < 20) t += ' ';
  lcd.print(t.substring(0, 20));
}

void drawPairingScreen() {
  // Iki sayfa: cihaz sifresi (uygulamada girilir) ve Wi-Fi/AP bilgileri.
  bool secondPage = ((millis() / 5000UL) % 2UL) == 1UL;

  if (!secondPage) {
    String shown = devicePassStr();
    if (shown.length() == 8) {
      shown = shown.substring(0, 4) + " " + shown.substring(4);
    }
    lcdLine(0, "== CIHAZ EKLE ==");
    lcdLine(1, "Cihaz Sifresi:");
    lcdLine(2, "   " + shown);
    lcdLine(3, "Uygulamadan sec");
  } else {
    lcdLine(0, "== WI-FI KURULUM ==");
    lcdLine(1, "AP: " + apSsid());
    lcdLine(2, "AP Sifre: " + apPassword());
    lcdLine(3, "Kod: " + pairCode);
  }
}

void drawNormalScreen() {
  DateTime now;
  if (displayNow(now)) {
    lcd.setCursor(0, 0);
    lcd.print("Saat : ");
    printTwoDigits(now.hour());   lcd.print(":");
    printTwoDigits(now.minute()); lcd.print(":");
    printTwoDigits(now.second());
    lcd.print("      ");

    lcd.setCursor(0, 1);
    lcd.print("Tarih: ");
    printTwoDigits(now.day());   lcd.print("/");
    printTwoDigits(now.month()); lcd.print("/");
    lcd.print(now.year());
    lcd.print("   ");
  } else {
    // RTC yok ve NTP henuz gelmediyse hata yerine bos saat goster.
    lcd.setCursor(0, 0);
    lcd.print("Saat : --:--:--    ");
    lcd.setCursor(0, 1);
    lcd.print("Tarih: --/--/----   ");
  }

  lcd.setCursor(0, 2);
  lcd.print("Sicaklik: ");
  if (isnan(lastTemp)) lcd.print("--.-");
  else lcd.print(lastTemp, 1);
  lcd.print(" C    ");

  lcd.setCursor(0, 3);
  lcd.print("Nem     : ");
  if (isnan(lastHum)) lcd.print("--.-");
  else lcd.print(lastHum, 1);
  lcd.print(" %    ");
}

void drawAlarmScreen() {
  lcd.setCursor(0, 0);
  lcd.print("####################");
  lcd.setCursor(0, 1);
  lcd.print("      UYARI!!!      ");
  lcd.setCursor(0, 2);
  lcd.print("   GAZ / DUMAN VAR  ");
  lcd.setCursor(0, 3);
  lcd.print("####################");
}

void drawCountdownScreen() {
  long remainingMs = (long)SILENCE_WAIT_MS - (long)(millis() - silenceStartTime);
  if (remainingMs < 0) remainingMs = 0;
  int remainingSec = remainingMs / 1000;

  lcd.setCursor(0, 0);
  lcd.print("Alarm susturuldu    ");
  lcd.setCursor(0, 1);
  lcd.print("Gaz kontrol ediliyor");
  lcd.setCursor(0, 2);
  lcd.print("Kalan sure: ");
  lcd.print(remainingSec);
  lcd.print(" sn   ");
  lcd.setCursor(0, 3);
  lcd.print("                    ");
}

void printTwoDigits(int val) {
  if (val < 10) lcd.print('0');
  lcd.print(val);
}