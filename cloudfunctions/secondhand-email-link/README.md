# 原微信账号绑定邮箱

原生小程序从「我的 → 设置 → 绑定登录邮箱」进入。函数核对微信运行时给出的 AppID、OpenID 和原账号记录，再核对 CloudBase Auth 签发的用户资料。成功后，微信小程序、Android 和 iOS 均可使用已验证邮箱登录该 UID。原有商品、用户资料和聊天继续沿用其原有主键。函数只读取原资料的编号和封禁状态。原生小程序退出后可选择「使用已绑定的邮箱登录」，服务端同时验证当前微信身份和邮箱验证码。读取历史资料并恢复登录前，两者须指向同一用户。

## 部署依赖

1. 在同一上海环境开启邮箱验证码，配置可发信的内置代发或已获批准的 SMTP。保留原微信身份源和用户名密码登录。
2. 创建集合 `secondhand_email_challenges`，将客户端读写权限都设置为禁止。函数通过服务端 SDK 访问它。集合保存请求编号、邮箱和账号的哈希、尝试次数及有效期。验证码和登录凭据不落库。过期在业务逻辑内强制执行。清理过期文档时可使用日期字段 `purgeAt`。
3. 此目录作为 Node.js Event 云函数 `secondhand-email-link` 部署，安装锁定依赖。在函数环境变量中设置本环境已有的 `CLOUDBASE_PUBLISHABLE_KEY`。客户端经 CloudBase 网关发送的用户令牌必须能从 `tcbContext.accessToken` 取得。
4. 原生小程序的 request 合法域名和共享客户端配置均需指向本环境的 HTTPS 网关。微信构建使用原来的真实 AppID。

## 核验

在仓库根目录运行 `node --test tests/email-link.test.js tests/native-email-login.test.js`。这些测试使用隔离的账号和邮箱数据。生产验收需要用户从原微信账号进入并在自己的邮箱收码，再在不同设备登录、比对账号编号。两个已经各有归属的账号不合并。服务端收到不同用户的绑定请求、过期请求，或无法从 Auth 回读已验证邮箱时都会拒绝确认。

腾讯云官方文档说明了已登录用户更新邮箱时的验证码流程，以及验证码登录过程。[Auth v3](https://docs.cloudbase.net/api-reference/webv3/authentication#updateuser) · [邮箱验证码登录](https://docs.cloudbase.net/authentication-v2/method/email-login)
