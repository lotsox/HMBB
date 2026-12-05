<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
import { ApiError, describeError, IS_MOCK, login, sendSmsVerify } from "../api";
import Icon from "../components/Icon.vue";
import { navigate, routes } from "../router";
import { session } from "../store";
import { SMS_VERIFICATION_MESSAGE } from "../types";

const CAPTCHA_ID = "128cd93a6b8d582e3d066acbad4cf6e5";
const CAPTCHA_INIT_TIMEOUT_MS = 15_000;
const CAPTCHA_TIMEOUT_MESSAGE = "人机验证加载超时，请重试";
const CAPTCHA_SCRIPT_MISSING_MESSAGE =
  "人机验证脚本未加载，请刷新页面重试；若仍失败，请清理浏览器缓存后重新加载。";
const CAPTCHA_RETRY_HINT = "请重试；若持续失败，请刷新页面以重新加载验证脚本。";

interface AlicomCaptchaInstance {
  onReady(cb: () => void): AlicomCaptchaInstance;
  onSuccess(cb: () => void): AlicomCaptchaInstance;
  onError(cb: (err: unknown) => void): AlicomCaptchaInstance;
  onClose(cb: () => void): AlicomCaptchaInstance;
  showCaptcha(): void;
  getValidate(): {
    captcha_id?: string;
    lot_number?: string;
    captcha_output?: string;
    pass_token?: string;
    gen_time?: string;
  } | false;
  destroy?(): void;
}

declare global {
  interface Window {
    initAlicom4?: (
      config: Record<string, unknown>,
      handler: (captchaObj: AlicomCaptchaInstance) => void,
    ) => void;
  }
}

const phone = ref("");
const pwd = ref("");
const showPwd = ref(false);
const smsRequired = ref(false);
const smsCode = ref("");
const sendingSms = ref(false);
const smsCooldown = ref(0);
const infoMsg = ref("");
const submitting = ref(false);
const error = ref("");

let cooldownTimer: ReturnType<typeof setInterval> | null = null;
let initTimer: ReturnType<typeof setTimeout> | null = null;
let activeCaptcha: AlicomCaptchaInstance | null = null;

/** Phone number the current SMS/captcha flow belongs to; used to reject stale callbacks. */
let smsPhone = "";
/** Monotonic attempt id: any callback from an older attempt is ignored. */
let captchaAttemptId = 0;

function stopCooldown(): void {
  if (cooldownTimer !== null) {
    clearInterval(cooldownTimer);
    cooldownTimer = null;
  }
}

function startCooldown(seconds = 60): void {
  stopCooldown();
  smsCooldown.value = seconds;
  cooldownTimer = setInterval(() => {
    smsCooldown.value -= 1;
    if (smsCooldown.value <= 0) {
      smsCooldown.value = 0;
      stopCooldown();
    }
  }, 1000);
}

function clearInitTimer(): void {
  if (initTimer !== null) {
    window.clearTimeout(initTimer);
    initTimer = null;
  }
}

function destroyCaptcha(): void {
  const instance = activeCaptcha;
  activeCaptcha = null;
  try {
    instance?.destroy?.();
  } catch {
    // ignore captcha teardown failures
  }
}

/** Read the Alicom error shape (`{ code, msg, desc }`) without trusting its runtime type. */
function readCaptchaError(err: unknown): { code: string; detail: string } {
  let code = "";
  let detail = "";

  if (typeof err === "string") {
    detail = err;
    if (err.includes("60204")) code = "60204";
  } else if (err && typeof err === "object") {
    const obj = err as Record<string, unknown>;
    for (const candidate of [obj.code, obj.errorCode, obj.error_code, obj.status]) {
      if (typeof candidate === "string" || typeof candidate === "number") {
        if (String(candidate).includes("60204")) {
          code = "60204";
          break;
        }
      }
    }
    for (const candidate of [obj.msg, obj.message]) {
      if (typeof candidate === "string" && candidate && candidate !== "Network failure") {
        detail = candidate;
        break;
      }
    }
    if (!detail && obj.desc && typeof obj.desc === "object") {
      const desc = obj.desc as Record<string, unknown>;
      if (typeof desc.detail === "string") detail = desc.detail;
    }
    if (!code && detail.includes("60204")) code = "60204";
  }

  return { code, detail };
}

function captchaErrorMessage(err: unknown): string {
  const { code, detail } = readCaptchaError(err);
  if (code === "60204") {
    return `人机验证脚本加载失败（错误码 60204），${CAPTCHA_RETRY_HINT}`;
  }
  if (detail) {
    return `人机验证加载失败：${detail}。${CAPTCHA_RETRY_HINT}`;
  }
  return `人机验证加载失败，${CAPTCHA_RETRY_HINT}`;
}

onBeforeUnmount(() => {
  captchaAttemptId += 1;
  clearInitTimer();
  stopCooldown();
  destroyCaptcha();
});

/**
 * A different phone number invalidates everything tied to the old one: pending SMS state,
 * cooldown, in-flight captcha attempt and any late callback from the previous attempt.
 */
watch(phone, value => {
  const next = value.trim();
  if (next === smsPhone) return;

  smsPhone = "";
  smsRequired.value = false;
  smsCode.value = "";
  stopCooldown();
  smsCooldown.value = 0;
  sendingSms.value = false;
  infoMsg.value = "";
  captchaAttemptId += 1;
  clearInitTimer();
  destroyCaptcha();
});

async function triggerSendSms(): Promise<void> {
  if (sendingSms.value || smsCooldown.value > 0) return;
  error.value = "";
  infoMsg.value = "";

  const trimmedPhone = phone.value.trim();
  if (!/^1\d{10}$/.test(trimmedPhone)) {
    error.value = "请输入 11 位手机号";
    return;
  }

  smsPhone = trimmedPhone;

  if (IS_MOCK) {
    sendingSms.value = true;
    try {
      await sendSmsVerify(trimmedPhone, {
        captchaId: CAPTCHA_ID,
        lotNumber: "mock-lot",
        captchaOutput: "mock-out",
        passToken: "mock-pass",
        genTime: String(Math.floor(Date.now() / 1000)),
      });
      infoMsg.value = "演示模式：短信验证码已发送，输入任意 4~6 位数字即可登录。";
      startCooldown(60);
    } catch (err) {
      error.value = describeError(err);
    } finally {
      sendingSms.value = false;
    }
    return;
  }

  if (typeof window.initAlicom4 !== "function") {
    captchaAttemptId += 1;
    clearInitTimer();
    destroyCaptcha();
    sendingSms.value = false;
    error.value = CAPTCHA_SCRIPT_MISSING_MESSAGE;
    return;
  }

  const attempt = ++captchaAttemptId;
  sendingSms.value = true;
  clearInitTimer();
  destroyCaptcha();

  initTimer = window.setTimeout(() => {
    initTimer = null;
    if (attempt !== captchaAttemptId) return;
    captchaAttemptId += 1;
    destroyCaptcha();
    sendingSms.value = false;
    error.value = CAPTCHA_TIMEOUT_MESSAGE;
  }, CAPTCHA_INIT_TIMEOUT_MS);

  const handleInitError = (err: unknown): void => {
    if (attempt !== captchaAttemptId) return;
    captchaAttemptId += 1;
    clearInitTimer();
    destroyCaptcha();
    sendingSms.value = false;
    error.value = captchaErrorMessage(err);
  };

  try {
    window.initAlicom4(
      {
        captchaId: CAPTCHA_ID,
        product: "bind",
        language: "zh",
        hideSuccess: true,
        protocol: "https://",
        // ct4.js reports init/network failures (notably 60204) through `config.onError`;
        // without this it throws from an async script callback and leaves the button locked.
        onError: handleInitError,
      },
      captchaObj => {
        if (attempt !== captchaAttemptId) {
          try {
            captchaObj.destroy?.();
          } catch {
            // ignore stale instance teardown failures
          }
          return;
        }

        activeCaptcha = captchaObj;
        captchaObj
          .onReady(() => {
            if (attempt !== captchaAttemptId) return;
            clearInitTimer();
            try {
              captchaObj.showCaptcha();
            } catch (err) {
              handleInitError(err);
            }
          })
          .onSuccess(async () => {
            if (attempt !== captchaAttemptId) return;
            clearInitTimer();
            const validate = captchaObj.getValidate();
            if (
              !validate ||
              !validate.lot_number ||
              !validate.captcha_output ||
              !validate.pass_token ||
              !validate.gen_time
            ) {
              captchaAttemptId += 1;
              destroyCaptcha();
              sendingSms.value = false;
              error.value = "人机验证返回参数不完整，请重试";
              return;
            }
            try {
              await sendSmsVerify(trimmedPhone, {
                captchaId: validate.captcha_id || CAPTCHA_ID,
                lotNumber: validate.lot_number,
                captchaOutput: validate.captcha_output,
                passToken: validate.pass_token,
                genTime: validate.gen_time,
              });
              if (attempt !== captchaAttemptId) return;
              infoMsg.value = "短信验证码已发送，请查收手机短信并输入验证码。";
              startCooldown(60);
            } catch (err) {
              if (attempt !== captchaAttemptId) return;
              error.value = describeError(err);
            } finally {
              if (attempt === captchaAttemptId) sendingSms.value = false;
            }
          })
          .onClose(() => {
            if (attempt !== captchaAttemptId) return;
            clearInitTimer();
            sendingSms.value = false;
          })
          .onError(err => {
            // Second layer: instance errors after a successful init.
            handleInitError(err);
          });
      },
    );
  } catch (err) {
    // Third layer: synchronous exceptions thrown by initAlicom4 itself.
    handleInitError(err);
  }
}

async function submit(): Promise<void> {
  if (submitting.value) return;
  error.value = "";
  infoMsg.value = "";

  const trimmedPhone = phone.value.trim();
  if (!/^1\d{10}$/.test(trimmedPhone)) {
    error.value = "请输入 11 位手机号";
    return;
  }
  if (!pwd.value) {
    error.value = "请输入密码";
    return;
  }
  if (smsRequired.value && smsCode.value.trim().length < 4) {
    error.value = "请输入手机收到的短信验证码";
    return;
  }

  submitting.value = true;
  try {
    const info = await login(trimmedPhone, pwd.value, smsRequired.value ? smsCode.value.trim() : undefined);
    session.value = info;
    pwd.value = "";
    smsCode.value = "";
    smsRequired.value = false;
    navigate(routes.devices);
  } catch (err) {
    if (err instanceof ApiError && err.reason === "sms_verification_required") {
      smsPhone = trimmedPhone;
      smsRequired.value = true;
      infoMsg.value = SMS_VERIFICATION_MESSAGE;
    } else {
      error.value = describeError(err);
    }
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="login">
    <aside class="login__hero">
      <div class="brand brand--on-dark">
        <span class="brand__mark"><Icon name="video" :size="18" /></span>
        <span class="brand__text">海马爸比 <span class="brand__light">Web 控制台</span></span>
      </div>

      <div class="login__pitch">
        <h1>随时随地，<br />看见宝宝的每一刻</h1>
        <p>
          通过本地网关安全访问您的海马爸比摄像头：观看高清直播、远程转动云台、调整夜视与侦测设置。
        </p>
        <ul class="login__points">
          <li><Icon name="check" :size="16" /> 本地网关直连，画面不经过第三方服务器</li>
          <li><Icon name="check" :size="16" /> 会话仅保存在 HttpOnly Cookie 中</li>
          <li><Icon name="check" :size="16" /> 浏览器不会保存任何设备凭据</li>
        </ul>
      </div>

      <div class="login__glow login__glow--a" aria-hidden="true" />
      <div class="login__glow login__glow--b" aria-hidden="true" />
    </aside>

    <section class="login__side">
      <form class="card login__card" novalidate @submit.prevent="submit">
        <header class="login__head">
          <h2>登录</h2>
          <p>使用海马爸比 App 的手机号账号登录</p>
        </header>

        <label class="field">
          <span class="field__label">手机号</span>
          <span class="input-wrap">
            <span class="input-wrap__icon"><Icon name="smartphone" :size="16" /></span>
            <input
              v-model="phone"
              class="input input--with-icon"
              type="tel"
              inputmode="numeric"
              autocomplete="tel"
              maxlength="11"
              placeholder="请输入手机号"
              :disabled="submitting"
            />
          </span>
        </label>

        <label class="field">
          <span class="field__label">密码</span>
          <span class="input-wrap">
            <span class="input-wrap__icon"><Icon name="lock" :size="16" /></span>
            <input
              v-model="pwd"
              class="input input--with-icon"
              :type="showPwd ? 'text' : 'password'"
              autocomplete="current-password"
              placeholder="请输入密码"
              :disabled="submitting"
            />
            <button
              type="button"
              class="input-wrap__action"
              :aria-label="showPwd ? '隐藏密码' : '显示密码'"
              :disabled="submitting"
              @click="showPwd = !showPwd"
            >
              <Icon :name="showPwd ? 'eye-off' : 'eye'" :size="16" />
            </button>
          </span>
        </label>

        <div v-if="smsRequired" class="field">
          <span class="field__label">短信验证码</span>
          <div class="sms-row">
            <span class="input-wrap sms-row__input">
              <span class="input-wrap__icon"><Icon name="shield" :size="16" /></span>
              <input
                v-model="smsCode"
                class="input input--with-icon"
                type="text"
                inputmode="numeric"
                autocomplete="one-time-code"
                maxlength="6"
                placeholder="请输入 6 位验证码"
                :disabled="submitting"
              />
            </span>
            <button
              type="button"
              class="btn btn--secondary sms-row__btn"
              :disabled="sendingSms || smsCooldown > 0 || submitting"
              @click="triggerSendSms"
            >
              <span v-if="sendingSms" class="spinner spinner--sm" />
              <span>
                {{
                  sendingSms
                    ? "验证中…"
                    : smsCooldown > 0
                      ? `${smsCooldown}s 后重试`
                      : "获取验证码"
                }}
              </span>
            </button>
          </div>
        </div>

        <p v-if="infoMsg" class="alert alert--info" role="status">
          <Icon name="info" :size="16" />
          <span>{{ infoMsg }}</span>
        </p>

        <p v-if="error" class="alert alert--error" role="alert">
          <Icon name="error" :size="16" />
          <span>{{ error }}</span>
        </p>

        <div v-if="IS_MOCK" class="alert alert--info">
          <Icon name="info" :size="16" />
          <span>
            演示模式：任意 11 位手机号与密码均可登录；密码填 <code>sms</code> 可体验短信验证流程。
          </span>
        </div>

        <button class="btn btn--primary btn--lg btn--block" type="submit" :disabled="submitting">
          <span v-if="submitting" class="spinner spinner--sm" />
          <Icon v-else name="logout" :size="16" />
          <span>{{ submitting ? "登录中…" : smsRequired ? "验证并登录" : "登录" }}</span>
        </button>

        <p class="login__foot">
          <Icon name="shield" :size="14" />
          登录凭据仅提交给本地网关（127.0.0.1:19000），浏览器不会保存任何令牌或密码。
        </p>
      </form>
    </section>
  </div>
</template>

<style scoped>
.login {
  display: grid;
  grid-template-columns: minmax(0, 1.05fr) minmax(0, 1fr);
  min-height: 100dvh;
}

/* ---- hero ---- */
.login__hero {
  position: relative;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  gap: 64px;
  padding: 40px 56px;
  background:
    radial-gradient(1200px 600px at -10% -10%, rgba(45, 212, 191, 0.18), transparent 60%),
    radial-gradient(900px 500px at 110% 110%, rgba(56, 189, 248, 0.14), transparent 60%),
    linear-gradient(160deg, #0d1b22 0%, #0a0e13 70%);
}

.login__pitch {
  position: relative;
  z-index: 1;
  max-width: 520px;
  margin: auto 0;
}

.login__pitch h1 {
  font-size: 40px;
  line-height: 1.2;
  font-weight: 700;
  letter-spacing: -0.01em;
}

.login__pitch p {
  margin-top: 18px;
  font-size: 16px;
  line-height: 1.7;
  color: var(--text-2);
}

.login__points {
  list-style: none;
  margin: 28px 0 0;
  padding: 0;
  display: grid;
  gap: 12px;
  color: var(--text-2);
  font-size: 14px;
}

.login__points li {
  display: flex;
  align-items: center;
  gap: 10px;
}

.login__points .icon {
  color: var(--accent);
}

.login__glow {
  position: absolute;
  border-radius: 50%;
  filter: blur(60px);
  opacity: 0.5;
  pointer-events: none;
}

.login__glow--a {
  width: 320px;
  height: 320px;
  right: -80px;
  top: 12%;
  background: rgba(45, 212, 191, 0.35);
  animation: float 9s ease-in-out infinite alternate;
}

.login__glow--b {
  width: 260px;
  height: 260px;
  left: 20%;
  bottom: -60px;
  background: rgba(56, 189, 248, 0.3);
  animation: float 11s ease-in-out infinite alternate-reverse;
}

@keyframes float {
  from {
    transform: translate3d(0, -14px, 0);
  }
  to {
    transform: translate3d(18px, 14px, 0);
  }
}

/* ---- form side ---- */
.login__side {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 40px 24px;
  background: var(--bg);
}

.login__card {
  width: min(100%, 420px);
  padding: 36px 32px 28px;
  display: grid;
  gap: 20px;
}

.login__head h2 {
  font-size: 26px;
  font-weight: 700;
}

.login__head p {
  margin-top: 6px;
  color: var(--text-2);
  font-size: 14px;
}

.login__foot {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-3);
  text-align: left;
}

.login__foot .icon {
  margin-top: 2px;
}

.sms-row {
  display: flex;
  gap: 10px;
  align-items: stretch;
}

.sms-row__input {
  flex: 1 1 auto;
}

.sms-row__btn {
  flex: 0 0 auto;
  min-width: 112px;
  white-space: nowrap;
}

@media (max-width: 960px) {
  .login {
    grid-template-columns: 1fr;
  }

  .login__hero {
    display: none;
  }

  .login__side {
    min-height: 100dvh;
    background:
      radial-gradient(700px 360px at 50% -10%, rgba(45, 212, 191, 0.14), transparent 60%),
      var(--bg);
  }
}

@media (max-width: 480px) {
  .login__side {
    padding: 20px 14px;
    align-items: flex-start;
  }

  .login__card {
    padding: 26px 20px 22px;
    margin-top: 8vh;
  }
}
</style>
