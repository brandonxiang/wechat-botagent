import qrcode from 'qrcode-terminal';

/** @param {string} content */
function asLoginLink(content) {
  // Preserve the server-issued link verbatim, including any encoded query parameters.
  if (!/^https:\/\//i.test(content) || /[\s\p{Cc}\p{Cf}\\]/u.test(content)) return undefined;
  try {
    const url = new URL(content);
    if (url.hostname && !url.username && !url.password) return content;
  } catch {
    // Non-URL payloads can still be rendered as a QR code.
  }
}

/**
 * @param {string} content
 * @param {{ linkOnly?: boolean, print?: (line: string) => void, render?: (content: string, options: { small: boolean }, done: (image: string) => void) => void }} [options]
 */
export function showQR(content, { linkOnly = false, print = console.log, render = qrcode.generate.bind(qrcode) } = {}) {
  const link = asLoginLink(content);
  if (!linkOnly) {
    try {
      render(content, { small: true }, image => {
        print('请用手机微信扫描二维码并确认授权：');
        print(image);
      });
    } catch {
      if (!link) throw new Error('无法渲染微信登录二维码');
    }
  }
  if (link) {
    print('微信扫码登录链接（请勿分享；打开后按页面提示操作）：');
    print(link);
  } else if (linkOnly) {
    throw new Error('微信本次未返回可打开的 HTTPS 链接，请去掉 --qr-link 后重试');
  }
  print('请保持此终端运行，直至微信确认登录。');
}
