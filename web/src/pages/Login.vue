<script setup lang="ts">
import { ref } from "vue";
import { ApiError, describeError, IS_MOCK, login } from "../api";
import Icon from "../components/Icon.vue";
import { navigate, routes } from "../router";
import { session } from "../store";
import { SMS_VERIFICATION_MESSAGE } from "../types";

const phone = ref("");
const pwd = ref("");
const showPwd = ref(false);
const submitting = ref(false);
const error = ref("");

async function submit(): Promise<void> {
  if (submitting.value) return;
  error.value = "";

  const trimmedPhone = phone.value.trim();
  if (!/^1\d{10}$/.test(trimmedPhone)) {
    error.value = "请输入 11 位手机号";
    return;
  }
  if (!pwd.value) {
    error.value = "请输入密码";
    return;
  }

  submitting.value = true;
  try {
    const info = await login(trimmedPhone, pwd.value);
    session.value = info;
    pwd.value = "";
    navigate(routes.devices);
  } catch (err) {
    error.value =
      err instanceof ApiError && err.reason === "sms_verification_required"
        ? SMS_VERIFICATION_MESSAGE
        : describeError(err);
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

        <p v-if="error" class="alert alert--error" role="alert">
          <Icon name="error" :size="16" />
          <span>{{ error }}</span>
        </p>

        <div v-if="IS_MOCK" class="alert alert--info">
          <Icon name="info" :size="16" />
          <span>
            演示模式：任意 11 位手机号与密码均可登录；密码填 <code>sms</code> 可预览短信验证提示。
          </span>
        </div>

        <button class="btn btn--primary btn--lg btn--block" type="submit" :disabled="submitting">
          <span v-if="submitting" class="spinner spinner--sm" />
          <Icon v-else name="logout" :size="16" />
          <span>{{ submitting ? "登录中…" : "登录" }}</span>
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
