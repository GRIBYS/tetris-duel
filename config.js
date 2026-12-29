/* Настройки проекта. Файл необязательный: без него игра работает,
   но аккаунты будут в «локальном» режиме (пароль хранится в базе хешем).

   Чтобы включить защищённые аккаунты:
   1. Firebase → Authentication → Sign-in method → Email/Password → Enable.
   2. Firebase → Project settings (шестерёнка) → Your apps → Web API Key.
   3. Вставьте этот ключ в authKey ниже и перезалейте файл на сайт.
   4. Правила базы — из FIREBASE-RULES.json (см. SECURITY.md).            */
window.TD_CONFIG = {
  authKey: 'AIzaSyC7E7H137h7TVqrJyodhzbbtA3PQyx0TAA'
};
