import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { checkUpstreamAllowed } from '@/lib/ssrf';
import { control, listRenderers, editRenderer, selectScreen } from '@/lib/dlna';

import { DeviceError } from '@/lib/manual-devices';

export const runtime = 'nodejs';

export async function POST(req: Request) {
  const denied = guardRequest(req);
  if (denied) return denied;
  if (process.env.DLNA_ENABLED === '0') return jsonError('此实例已关闭 DLNA', 403);
  const site = req.headers.get('sec-fetch-site');
  const origin = req.headers.get('origin');
  if (
    req.headers.get('x-libretv-dlna') !== '1' ||
    (site && site !== 'same-origin') ||
    !origin ||
    !['http://', 'https://'].some((p) => origin === p + req.headers.get('host')) ||
    req.headers.get('content-type')?.split(';')[0] !== 'application/json'
  ) {
    return jsonError('请在 LibreTV 播放页操作', 403);
  }
  if (Number(req.headers.get('content-length')) > 12288) return jsonError('请求过长', 413);
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== 'object') return jsonError('请求格式错误', 400);
  const { action, id } = body;
  try {
    if (action === 'discover') return NextResponse.json(await listRenderers(body.refresh === true));
    if (action === 'progress') return NextResponse.json(await listRenderers(false, true));
    if (action === 'add')
      return NextResponse.json(await editRenderer('add', body.address, req.signal));
    if (typeof id !== 'string' || id.length !== 36) return jsonError('请选择电视', 400);
    if (action === 'select') return NextResponse.json(await selectScreen(id));
    if (action === 'remove') return NextResponse.json(await editRenderer('remove', id));
    if (action === 'cast') {
      const { url, title, seconds } = body;
      if (
        typeof url !== 'string' ||
        url.length > 8192 ||
        !/^https?:\/\//i.test(url) ||
        !URL.canParse(url) ||
        new URL(url).username ||
        new URL(url).password ||
        !(await checkUpstreamAllowed(url)).ok
      )
        return jsonError('电视需要可直连的公网播放地址，请换源', 400);
      const label =
        typeof title === 'string' ? title.slice(0, 128).replace(/[\x00-\x1f]/g, ' ') : 'LibreTV';
      const time = Number.isFinite(seconds) && seconds > 0 && seconds < 86400 ? seconds : 0;
      return NextResponse.json(await control(id, { action, url, title: label, seconds: time }));
    }
    if (action === 'stop' || action === 'pause' || action === 'resume') {
      return NextResponse.json(await control(id, { action }));
    }
    return jsonError('不支持的操作', 400);
  } catch (err) {
    if (err instanceof DeviceError) return jsonError(err.message, err.status);
    if (action === 'add' || action === 'remove')
      return jsonError('更新设备失败，请稍后再试。', 502);
    return jsonError(
      action === 'discover'
        ? '设备发现失败，请检查电视和网络'
        : '电视未能执行操作，请刷新设备或更换片源',
      502
    );
  }
}
