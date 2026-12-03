# 原微信账号绑定邮箱

原生小程序从「我的 → 设置 → 绑定登录邮箱」进入。先通过原生云函数校验微信运行时的 AppID、OpenID 及历史账号。然后用 CloudBase 官方 SDK 的 `signInWithOpenId({ useWxCloud: true })` 换票。后续小程序绑定请求仍走原生云函数，不依赖微信小程序的 HTTP 域名白名单。每次请求都核对 CloudBase Auth 发出的用户令牌和原微信 OpenID。函数不接收普通请求提交的微信身份，不返回用户令牌。客户端仅在内存保持核验会话。

绑定成功后，微信小程序、Android 和 iOS 可使用已验证邮箱登录该 CloudBase UID。原有商品、用户资料和聊天继续沿用原主键，此函数不写入这些集合。原生小程序退出后可选择「使用已绑定的邮箱登录」，服务端同时验证当前微信身份和邮箱验证码，两者必须指向同一用户。

部分环境保存邮箱后，CloudBase `user/me` 不提供该邮箱的验证标志。此时显示「已保存，尚待确认登录」。只有用正常邮箱验证码登录取得原来的 CloudBase UID 和原微信身份后，才报绑定完成。登录结果在现有私有集合保存邮箱和原身份的摘要，不保留验证码、明文邮箱或会话。

启动和恢复账号时保留设备已有的旧商品、会话和通知缓存。旧版本的设备缓存没有可核对的所有者，因此恢复账号不把这些发布和收藏写到当前用户，也不按内容相似度删除商品和照片。云端已发布商品和聊天继续使用原来的主键。

## 部署依赖

1. 确认目标上海环境已有原微信身份源及所需的登录方式。部署函数时可以先使用原微信账号登录并查询邮箱绑定状态。
2. 创建集合 `secondhand_email_challenges`，将客户端读写权限都设置为禁止。函数通过服务端 SDK 访问它。集合保存请求编号、邮箱和账号的哈希、尝试次数及有效期。验证码和登录凭据不落库。过期在业务逻辑内强制执行。清理过期文档时可使用日期字段 `purgeAt`。
3. 此目录作为 Node.js Event 云函数 `secondhand-email-link` 部署，安装锁定依赖。在函数环境变量中使用本环境已有的 `CLOUDBASE_PUBLISHABLE_KEY`。Android 和 iOS 客户端经 CloudBase 网关发送的用户令牌仍从 `tcbContext.accessToken` 取得。升版时先验证独立分支，备份原函数包，只更新该函数代码，再切换小程序预览。旧版普通 HTTP 微信换票不再支持。
4. 原生小程序的 request 合法域名和共享客户端配置均需指向本环境的 HTTPS 网关。微信构建使用原来的真实 AppID。

## 启用与暂停验证码发送

本函数默认暂停发送。只有函数环境变量 `EMAIL_DELIVERY_ENABLED` 精确等于小写字符串 `true` 时才允许发送。请先确认发信通道、额度与费用，再配置环境的邮箱验证码登录及内置代发或已获批准的 SMTP，最后设置此变量。设为 `false` 或移除变量可暂停新的绑定和登录验证码。暂停后生效的新调用返回 `EMAIL_DELIVERY_DISABLED`，已发出的验证码在原有效期内仍可验证。

绑定状态响应中的 `emailAvailable` 表示可查询邮箱功能，`emailLinked` 表示该用户已有已验证邮箱，`emailDeliveryEnabled` 表示本函数允许请求新验证码。该开关仅覆盖本函数的 `begin` 和 `emailLoginBegin`。直接使用 CloudBase Auth 的客户端遵循环境自己的邮箱登录和发信配置。[腾讯云登录配置](https://docs.cloudbase.net/api-reference/manager/node/login-config)

## 核验

在仓库根目录运行 `node --test tests/*.test.js`。这些测试使用隔离的账号和邮箱数据。生产验收需要用户从原微信账号进入并在自己的邮箱收码，再在不同设备登录、比对账号编号。两个已经各有归属的账号不合并。服务端收到不同用户的绑定请求、过期请求，或无法从 Auth 回读已验证邮箱时都会拒绝确认。

腾讯云官方文档说明了已登录用户更新邮箱时的验证码流程，以及验证码登录过程。[Auth v3](https://docs.cloudbase.net/api-reference/webv3/authentication#updateuser) · [邮箱验证码登录](https://docs.cloudbase.net/authentication-v2/method/email-login)
