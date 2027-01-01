from base64 import b64encode
from types import SimpleNamespace as NS
from unittest import TestCase
from unittest.mock import patch

from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.api.deps import WorkspaceContext
from app.api.routers.im import (
    FeishuConfigRequest,
    cancel_feishu_qr,
    cancel_wechat_qr,
    create_code,
    delete_config,
    delete_wechat_config,
    poll_feishu_qr,
    poll_wechat_qr,
    reconnect_feishu,
    reconnect_wechat,
    save_config,
    start_feishu_qr,
    start_wechat_qr,
    status,
    unbind,
    wechat_status,
)
from app.core.config import Settings
from app.core.database import Base
from app.core.errors import AppError
from app.core.security import Principal
from app.domain.im_models import (
    ChannelConversation,
    ChannelDeliveryRecord,
    ChannelMessage,
    ChannelMessagePart,
    IMBinding,
    IMBindingCode,
    IMChannelConfig,
    IMChannelState,
    IMInbound,
    IMMessageContext,
    IMOutbound,
)
from app.domain.migration_models import MaintenanceLock
from app.domain.models import ChatSession, DurableJob, User, Workspace
from app.services import im_channels as im
from app.services.im_feishu import parse_event
from app.services.im_wechat import chunk_text, parse_message as parse_wechat_message, wechat_qr_manager


class TestIMChannels(TestCase):
    def setUp(self):
        self.engine = create_engine('sqlite://')
        models = (
            User,
            Workspace,
            ChatSession,
            DurableJob,
            MaintenanceLock,
            IMChannelConfig,
            IMChannelState,
            IMBindingCode,
            IMBinding,
            IMInbound,
            IMMessageContext,
            IMOutbound,
            ChannelConversation,
            ChannelMessage,
            ChannelMessagePart,
            ChannelDeliveryRecord,
        )
        Base.metadata.create_all(self.engine, tables=[m.__table__ for m in models])
        self.db = Session(self.engine, expire_on_commit=False)
        self.addCleanup(self.engine.dispose)
        self.addCleanup(self.db.close)
        self.conn = 'feishu:test'
        for uid in ('a', 'b'):
            self.db.add(User(id=uid, tenant_id='t', username=uid, username_normalized=uid, password_hash='unused'))
            self.db.add(Workspace(id=uid, tenant_id='t', owner_user_id=uid, name=uid))
        self.db.commit()

    def context(self, uid):
        return WorkspaceContext(Principal(uid, uid, 't', 'test'), self.db.get(Workspace, uid), frozenset())

    def test_one_time_binding_rejects_cross_user_rebind_and_duplicates(self):
        a, b = (im.issue_code(self.db, self.context(uid), self.conn) for uid in ('a', 'b'))
        im.intake(self.db, self.conn, 'sender-a', 'bind-a', f'/bind {a}')
        im.intake(self.db, self.conn, 'sender-a', 'bind-a', f'/bind {a}')
        im.intake(self.db, self.conn, 'sender-b', 'replay-a', f'/bind {a}')
        im.intake(self.db, self.conn, 'sender-a', 'steal-b', f'/bind {b}')
        im.intake(self.db, self.conn, 'sender-b', 'bind-b', f'/bind {b}')
        im.intake(self.db, self.conn, 'sender-a', 'normal-a', 'question')
        rows = {r.message_id: (r.workspace_id, r.text) for r in self.db.scalars(select(IMInbound))}
        self.assertEqual(rows, {'bind-a': ('a', ''), 'bind-b': ('b', ''), 'normal-a': ('a', 'question')})
        self.assertEqual(len(list(self.db.scalars(select(DurableJob)))), 3)

    def test_durable_delivery_retry_and_revocation(self):
        code = im.issue_code(self.db, self.context('a'), self.conn)
        im.intake(self.db, self.conn, 'sender-a', 'bind', f'/bind {code}')
        row_id = self.db.scalar(select(IMInbound.id))
        with patch.object(im, 'feishu_connection', return_value=self.conn):
            self.assertTrue(im.process(self.db, None, row_id))
            self.assertTrue(im.process(self.db, None, row_id))
            with patch('app.services.im_feishu.send_text', side_effect=im.AppError(503, 'temporarily_down', 'try again')) as send:
                with self.assertRaises(im.AppError):
                    im.deliver(self.db, row_id)
                self.assertEqual(send.call_args.args[2], row_id)
                self.assertEqual(self.db.get(IMOutbound, row_id).status, 'sending')
                unbind(self.db, self.context('a'))
                im.deliver(self.db, row_id)
                self.assertEqual(send.call_count, 1)
        self.assertEqual(self.db.get(IMOutbound, row_id).status, 'cancelled')

    def test_same_tick_inbound_messages_cannot_overtake_binding(self):
        from sqlalchemy import event

        tick = im.utc_now()

        def same_tick(_mapper, _connection, row):
            # Reverse lexical order to expose an accidental UUID tie-break.
            row.id = '00000000-0000-4000-8000-00000000000' + ('2' if row.message_id == 'bind' else '1')
            if row.created_at is None:
                row.created_at = tick

        event.listen(IMInbound, 'before_insert', same_tick)
        self.addCleanup(event.remove, IMInbound, 'before_insert', same_tick)
        code = im.issue_code(self.db, self.context('a'), self.conn)
        with patch('app.repositories.domain.utc_now', return_value=tick), patch.object(im, 'utc_now', return_value=tick):
            im.intake(self.db, self.conn, 'sender-a', 'bind', f'/bind {code}')
            im.intake(self.db, self.conn, 'sender-a', 'question', 'explain')
        with Session(self.engine, expire_on_commit=False) as worker:
            first = worker.scalar(select(IMInbound).where(IMInbound.message_id == 'bind'))
            second = worker.scalar(select(IMInbound).where(IMInbound.message_id == 'question'))
            with patch.object(im, 'feishu_connection', return_value=self.conn), patch.object(im, '_answer', return_value='answer') as generate:
                self.assertFalse(im.process(worker, None, second.id))
                generate.assert_not_called()
                self.assertLess(first.created_at, second.created_at)
                self.assertTrue(im.process(worker, None, first.id))

    def test_send_retry_does_not_generate_again(self):
        code = im.issue_code(self.db, self.context('a'), self.conn)
        im.intake(self.db, self.conn, 'sender-a', 'bind', f'/bind {code}')
        im.intake(self.db, self.conn, 'sender-a', 'question', 'explain')
        with Session(self.engine, expire_on_commit=False) as worker:
            first = worker.scalar(select(IMInbound.id).where(IMInbound.message_id == 'bind'))
            second = worker.scalar(select(IMInbound.id).where(IMInbound.message_id == 'question'))
            with patch.object(im, 'feishu_connection', return_value=self.conn), patch.object(im, '_answer', return_value='answer') as generate:
                self.assertFalse(im.process(worker, None, second))
                self.assertTrue(im.process(worker, None, first))
                self.assertTrue(im.process(worker, None, second))
                with patch('app.services.im_feishu.send_text', side_effect=[im.AppError(503, 'temporarily_down', 'try again'), 'receipt']) as send:
                    with self.assertRaises(im.AppError):
                        im.deliver(worker, second)
                    im.deliver(worker, second)
                    self.assertEqual([c.args for c in send.call_args_list], [('sender-a', 'answer', second)] * 2)
                self.assertTrue(im.process(worker, None, second))
                generate.assert_called_once()
                self.assertEqual(worker.get(IMOutbound, second).status, 'sent')

    def test_feishu_filters_groups_and_non_text(self):
        msg = NS(chat_type='p2p', message_type='text', message_id='mid', content='{"text":" 问题 "}')
        data = NS(event=NS(message=msg, sender=NS(sender_type='user', sender_id=NS(open_id='sid'))))
        self.assertEqual(parse_event(data), ('sid', 'mid', '问题'))
        msg.chat_type = 'group'
        self.assertIsNone(parse_event(data))
        msg.chat_type, msg.message_type = 'p2p', 'image'
        self.assertIsNone(parse_event(data))

    def test_per_user_feishu_config_isolation_and_delivery(self):
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as tmp:
            settings = Settings(
                storage_root=Path(tmp),
                secret_provider='environment',
                master_key='test-master-key-for-im-channels',
                durable_queue_enabled=True,
            )
            ctx_a = self.context('a')
            ctx_b = self.context('b')

            with patch('app.api.routers.im.feishu_listener_manager.wake') as wake:
                st_a = status(self.db, ctx_a, settings)
                self.assertFalse(st_a['configured'])

                saved_a = save_config(FeishuConfigRequest(app_id='cli_user_a', app_secret='sec_a'), self.db, ctx_a, settings)
                self.assertTrue(saved_a['configured'])
                self.assertEqual(saved_a['config_source'], 'user')
                self.assertEqual(saved_a['app_id'], 'cli_user_a')
                self.assertEqual(wake.call_count, 1)

                # User B still sees unconfigured and cannot reuse User A's app_id
                self.assertFalse(status(self.db, ctx_b, settings)['configured'])
                with self.assertRaises(AppError) as conflict:
                    save_config(FeishuConfigRequest(app_id='cli_user_a', app_secret='sec_b'), self.db, ctx_b, settings)
                self.assertEqual(conflict.exception.status_code, 409)

                # User B configures their own bot
                saved_b = save_config(FeishuConfigRequest(app_id='cli_user_b', app_secret='sec_b'), self.db, ctx_b, settings)
                self.assertEqual(saved_b['app_id'], 'cli_user_b')

                # Binding & delivery use User A's decrypted credentials
                code_a = create_code(self.db, ctx_a, settings)['code']
                im.intake(self.db, 'feishu:cli_user_a', 'sender-a', 'm-a', f'/bind {code_a}')
                row_id = self.db.scalar(select(IMInbound.id).where(IMInbound.message_id == 'm-a'))
                self.assertTrue(im.process(self.db, settings, row_id))
                with patch('app.services.im_feishu.send_text', return_value='rcpt-1') as send:
                    im.deliver(self.db, row_id, settings=settings)
                self.assertEqual(send.call_args.kwargs, {'app_id': 'cli_user_a', 'app_secret': 'sec_a'})

                # Deleting config removes binding and marks unconfigured
                deleted = delete_config(self.db, ctx_a, settings)
                self.assertFalse(deleted['configured'])
                self.assertFalse(deleted['bound'])

    def test_feishu_qr_registration_auto_binds_and_isolates_users(self):
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as tmp:
            settings = Settings(
                storage_root=Path(tmp),
                secret_provider='environment',
                master_key='test-master-key-for-im-channels',
                durable_queue_enabled=True,
            )
            ctx_a = self.context('a')
            ctx_b = self.context('b')

            responses = [
                {'supported_auth_methods': ['client_secret']},
                {
                    'device_code': 'dev-code-1',
                    'user_code': 'ABCD-1234',
                    'verification_uri_complete': 'https://open.feishu.cn/page/launcher?user_code=ABCD-1234',
                    'expires_in': 600,
                    'interval': 5,
                },
                {'error': 'authorization_pending'},
                {'error': 'slow_down'},
                {
                    'client_id': 'cli_qr_a',
                    'client_secret': 'sec_qr_a',
                    'user_info': {'open_id': 'ou_qr_a', 'tenant_brand': 'feishu'},
                },
            ]
            with (
                patch('app.services.im_feishu._post_registration', side_effect=responses),
                patch('app.api.routers.im.feishu_listener_manager.wake') as wake,
            ):
                started = start_feishu_qr(ctx_a, settings)
                sid = started['session_id']
                self.assertEqual(started['user_code'], 'ABCD-1234')
                self.assertIn('user_code=ABCD-1234', started['qr_url'])

                # Another user cannot poll user A's QR session
                self.assertEqual(poll_feishu_qr(sid, self.db, ctx_b, settings), {'status': 'expired'})

                pending = poll_feishu_qr(sid, self.db, ctx_a, settings)
                self.assertEqual(pending, {'status': 'pending', 'interval': 5})

                slowed = poll_feishu_qr(sid, self.db, ctx_a, settings)
                self.assertEqual(slowed, {'status': 'pending', 'interval': 10})

                confirmed = poll_feishu_qr(sid, self.db, ctx_a, settings)
                self.assertEqual(confirmed['status'], 'confirmed')
                self.assertTrue(confirmed['channel_status']['configured'])
                self.assertTrue(confirmed['channel_status']['bound'])
                self.assertEqual(confirmed['channel_status']['app_id'], 'cli_qr_a')
                self.assertEqual(wake.call_count, 1)

                # Session is consumed after confirmation
                self.assertEqual(poll_feishu_qr(sid, self.db, ctx_a, settings), {'status': 'expired'})
                cancel_feishu_qr(sid, ctx_a)

    def test_wechat_qr_login_inbound_context_delivery_and_session_expiry(self):
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as tmp:
            settings = Settings(
                storage_root=Path(tmp),
                secret_provider='environment',
                master_key='test-master-key-for-im-channels',
                durable_queue_enabled=True,
            )
            ctx_a = self.context('a')
            ctx_b = self.context('b')

            self.assertFalse(wechat_status(self.db, ctx_a, settings)['configured'])

            with (
                patch.object(
                    wechat_qr_manager,
                    'start',
                    return_value={'session_id': 'wx-sid-1', 'qr_url': 'https://liteapp.weixin.qq.com/q/test', 'expires_in': 300},
                ),
                patch.object(
                    wechat_qr_manager,
                    'get_status',
                    side_effect=[
                        {'status': 'wait'},
                        {'status': 'scanned'},
                        {
                            'status': 'confirmed',
                            'result': {
                                'bot_token': 'wx-token-1',
                                'bot_id': 'bot_a@im.bot',
                                'ilink_user_id': 'wx_user_a@im.wechat',
                                'base_url': 'https://ilinkai.weixin.qq.com',
                            },
                        },
                    ],
                ),
                patch.object(wechat_qr_manager, 'consume') as consume,
                patch('app.api.routers.im.wechat_listener_manager.wake') as wake,
            ):
                started = start_wechat_qr(ctx_a, settings)
                self.assertEqual(started['session_id'], 'wx-sid-1')
                self.assertEqual(poll_wechat_qr('wx-sid-1', self.db, ctx_a, settings), {'status': 'wait'})
                self.assertEqual(poll_wechat_qr('wx-sid-1', self.db, ctx_a, settings), {'status': 'scanned'})
                confirmed = poll_wechat_qr('wx-sid-1', self.db, ctx_a, settings)
                self.assertEqual(confirmed['status'], 'confirmed')
                self.assertTrue(confirmed['channel_status']['configured'])
                self.assertTrue(confirmed['channel_status']['bound'])
                self.assertEqual(confirmed['channel_status']['bot_id'], 'bot_a@im.bot')
                self.assertFalse(confirmed['channel_status']['session_expired'])
                consume.assert_called_once()
                self.assertEqual(wake.call_count, 1)

            # User B remains unconfigured
            self.assertFalse(wechat_status(self.db, ctx_b, settings)['configured'])

            # Inbound WeChat message persists context_token and delivers via im_wechat.send_text
            im.intake(
                self.db,
                'wechat:bot_a@im.bot',
                'wx_user_a@im.wechat',
                'wx-msg-1',
                '什么是快速排序？',
                context_token='ctx-tok-123',
            )
            row_id = self.db.scalar(select(IMInbound.id).where(IMInbound.message_id == 'wx-msg-1'))
            with patch.object(im, '_answer', return_value='快速排序是一种分治算法。'):
                self.assertTrue(im.process(self.db, settings, row_id))
            with patch('app.services.im_wechat.send_text', return_value='wx-rcpt-1') as send_wx:
                im.deliver(self.db, row_id, settings=settings)
            self.assertEqual(send_wx.call_args.args, ('wx_user_a@im.wechat', '快速排序是一种分治算法。', row_id))
            self.assertEqual(
                send_wx.call_args.kwargs,
                {
                    'bot_token': 'wx-token-1',
                    'base_url': 'https://ilinkai.weixin.qq.com',
                    'context_token': 'ctx-tok-123',
                },
            )
            self.assertEqual(self.db.get(IMOutbound, row_id).status, 'sent')

            # Session expiration error marks IMChannelState.session_expired
            im.intake(
                self.db,
                'wechat:bot_a@im.bot',
                'wx_user_a@im.wechat',
                'wx-msg-2',
                '继续解释',
                context_token='ctx-tok-456',
            )
            row2_id = self.db.scalar(select(IMInbound.id).where(IMInbound.message_id == 'wx-msg-2'))
            with patch.object(im, '_answer', return_value='第二段回复'):
                self.assertTrue(im.process(self.db, settings, row2_id))
            with patch('app.services.im_wechat.send_text', side_effect=AppError(422, 'wechat_session_expired', 'expired')):
                im.deliver(self.db, row2_id, settings=settings)
            self.assertEqual(self.db.get(IMOutbound, row2_id).status, 'failed')
            self.assertTrue(wechat_status(self.db, ctx_a, settings)['session_expired'])

            # Disconnect removes WeChat config and binding
            with patch('app.api.routers.im.wechat_listener_manager.wake') as wake_del:
                disconnected = delete_wechat_config(self.db, ctx_a, settings)
                self.assertFalse(disconnected['configured'])
                self.assertFalse(disconnected['bound'])
                self.assertEqual(wake_del.call_count, 1)
            cancel_wechat_qr('wx-sid-1', ctx_a)

    def test_wechat_message_parser_and_chunker(self):
        parsed = parse_wechat_message({
            'message_type': 1,
            'from_user_id': 'u1@im.wechat',
            'message_id': 98765,
            'context_token': 'ctx-1',
            'item_list': [{'type': 1, 'text_item': {'text': ' 你好 '}}, {'type': 2}],
        })
        self.assertEqual(parsed, ('u1@im.wechat', '98765', '你好', 'ctx-1'))
        # Bot echo message ignored
        self.assertIsNone(parse_wechat_message({
            'message_type': 2,
            'from_user_id': 'u1@im.wechat',
            'message_id': 98766,
            'item_list': [{'type': 1, 'text_item': {'text': 'hi'}}],
        }))
        chunks = chunk_text(('a' * 1000) + '\n\n' + ('b' * 1000), limit=1200)
        self.assertEqual(chunks, ['a' * 1000, 'b' * 1000])

    def test_rich_parsers_for_feishu_and_wechat_media(self):
        from app.services.im_feishu import parse_event_rich
        from app.services.im_wechat import _aes_ecb_decrypt, _aes_ecb_encrypt, parse_message_rich

        # Feishu image, file, audio, post
        sender = NS(sender_type='user', sender_id=NS(open_id='ou_1'))
        img_event = NS(event=NS(message=NS(chat_type='p2p', message_type='image', message_id='m1', content='{"image_key":"img_k1"}'), sender=sender))
        self.assertEqual(parse_event_rich(img_event)['media'][0]['file_key'], 'img_k1')

        file_event = NS(event=NS(message=NS(chat_type='p2p', message_type='file', message_id='m2', content='{"file_key":"fk_1","file_name":"notes.pdf"}'), sender=sender))
        parsed_file = parse_event_rich(file_event)
        self.assertEqual(parsed_file['media'][0]['kind'], 'file')
        self.assertEqual(parsed_file['media'][0]['filename'], 'notes.pdf')

        audio_event = NS(event=NS(message=NS(chat_type='p2p', message_type='audio', message_id='m3', content='{"file_key":"ak_1","duration":2400}'), sender=sender))
        parsed_audio = parse_event_rich(audio_event)
        self.assertEqual(parsed_audio['media'][0]['kind'], 'audio')
        self.assertEqual(parsed_audio['media'][0]['duration_ms'], 2400)

        post_event = NS(event=NS(message=NS(chat_type='p2p', message_type='post', message_id='m4', content='{"title":"标题","content":[[{"tag":"text","text":"正文"},{"tag":"img","image_key":"img_p1"}]]}'), sender=sender))
        parsed_post = parse_event_rich(post_event)
        self.assertIn('标题', parsed_post['text'])
        self.assertIn('正文', parsed_post['text'])
        self.assertEqual(parsed_post['media'][0]['file_key'], 'img_p1')

        # WeChat voice, image, file, and AES-128-ECB roundtrip
        key = b'0123456789abcdef'
        wx_msg = {
            'message_type': 1,
            'from_user_id': 'u1@im.wechat',
            'message_id': 'wx-m1',
            'context_token': 'ctx-wx',
            'item_list': [
                {'type': 2, 'image_item': {'url': 'https://example.com/1.png'}},
                {'type': 3, 'voice_item': {'encode_type': 6, 'playtime': 1800, 'text': '你好世界', 'media': {'encrypt_query_param': 'enc1', 'aes_key': b64encode(key.hex().encode('ascii')).decode('ascii')}}},
                {'type': 4, 'file_item': {'file_name': 'report.docx', 'media': {'url': 'https://example.com/report.docx'}}},
            ],
        }
        parsed_wx = parse_message_rich(wx_msg)
        self.assertEqual(len(parsed_wx['media']), 3)
        self.assertEqual([m['kind'] for m in parsed_wx['media']], ['image', 'audio', 'file'])
        self.assertEqual(parsed_wx['media'][1]['wechat_asr_text'], '你好世界')
        self.assertEqual(parsed_wx['media'][2]['filename'], 'report.docx')

        key = b'0123456789abcdef'
        plaintext = b'hello wechat media payload'
        self.assertEqual(_aes_ecb_decrypt(_aes_ecb_encrypt(plaintext, key), key), plaintext)

    def test_inbound_file_asr_html_to_image_and_tts_delivery(self):
        import json
        import tempfile
        from pathlib import Path
        from app.api.routers.im import save_config
        from app.providers.ports.tts import TTSAudioChunk
        from app.services.im_media import detect_tts_request, extract_html_blocks, render_html_to_png

        # 1. TTS intent detection & HTML extraction + PNG rendering
        tts_on, cleaned = detect_tts_request('/tts 解释一下牛顿第二定律')
        self.assertTrue(tts_on)
        self.assertEqual(cleaned, '解释一下牛顿第二定律')
        tts_nl, _ = detect_tts_request('请用语音回复我什么是量子纠缠')
        self.assertTrue(tts_nl)
        tts_off, _ = detect_tts_request('什么是勾股定理？')
        self.assertFalse(tts_off)

        cleaned_md, html_blocks = extract_html_blocks('结果如下：\n```html\n<h1>标题</h1><p>内容段落</p>\n```')
        self.assertEqual(len(html_blocks), 1)
        self.assertIn('HTML 内容已转为图片发送', cleaned_md)
        png_bytes = render_html_to_png(html_blocks[0])
        self.assertTrue(png_bytes.startswith(b'\x89PNG'))

        # 2. Full end-to-end IM flow: inbound audio (ASR) + file + HTML-to-image + TTS reply
        with tempfile.TemporaryDirectory() as tmp:
            engine = create_engine('sqlite://')
            Base.metadata.create_all(engine)
            db = Session(engine, expire_on_commit=False)
            self.addCleanup(engine.dispose)
            self.addCleanup(db.close)
            db.add(User(id='a', tenant_id='t', username='a', username_normalized='a', password_hash='unused'))
            db.add(Workspace(id='a', tenant_id='t', owner_user_id='a', name='a'))
            db.commit()

            settings = Settings(
                storage_root=Path(tmp),
                secret_provider='environment',
                master_key='test-master-key-for-im-channels',
                durable_queue_enabled=True,
            )
            ctx_a = WorkspaceContext(Principal('a', 'a', 't', 'test'), db.get(Workspace, 'a'), frozenset({'workspace.read', 'workspace.write'}))

            with patch('app.api.routers.im.feishu_listener_manager.wake'):
                save_config(FeishuConfigRequest(app_id='cli_media_a', app_secret='sec_media_a'), db, ctx_a, settings)
            code = create_code(db, ctx_a, settings)['code']
            im.intake(db, 'feishu:cli_media_a', 'sender-a', 'bind-m', f'/bind {code}')
            bind_row = db.scalar(select(IMInbound.id).where(IMInbound.message_id == 'bind-m'))
            self.assertTrue(im.process(db, settings, bind_row))

            # Intake an inbound message with an audio attachment + text file + TTS request
            im.intake(
                db,
                'feishu:cli_media_a',
                'sender-a',
                'msg-media-1',
                '请用语音回复我并总结附件',
                media=[
                    {'kind': 'audio', 'source': 'feishu', 'message_id': 'msg-media-1', 'file_key': 'aud_1', 'resource_type': 'file', 'filename': 'voice.ogg', 'mime_type': 'audio/ogg'},
                    {'kind': 'file', 'source': 'feishu', 'message_id': 'msg-media-1', 'file_key': 'doc_1', 'resource_type': 'file', 'filename': 'note.txt', 'mime_type': 'text/plain'},
                ],
            )
            row_id = db.scalar(select(IMInbound.id).where(IMInbound.message_id == 'msg-media-1'))

            class _FakeTTS:
                async def stream(self, text: str, *, session_id=None):
                    yield TTSAudioChunk(audio=b'\x00\x01' * 4800, sample_rate=24000, channels=1)

                async def cancel(self, session_id=None):
                    pass

                async def close(self):
                    pass

            with (
                patch('app.services.im_feishu.download_message_resource', side_effect=[b'OggS-fake-audio', b'hello world notes']),
                patch('app.services.im_media.transcribe_im_audio', return_value='这是语音识别的文本'),
                patch.object(im, '_answer', return_value='总结完成：\n```html\n<h1>总结卡片</h1><p>第一点</p>\n```') as mock_ans,
                patch('app.services.im_media.tts_provider_for_workspace', return_value=_FakeTTS()),
            ):
                self.assertTrue(im.process(db, settings, row_id))
                self.assertIn('这是语音识别的文本', mock_ans.call_args.kwargs['prompt_text'])
                self.assertEqual(len(mock_ans.call_args.kwargs['file_ids']), 2)

            outbound = db.get(IMOutbound, row_id)
            outbound_media = json.loads(outbound.media_json)
            self.assertEqual([m['kind'] for m in outbound_media], ['image', 'audio'])

            with (
                patch('app.services.im_feishu.send_text', return_value='rcpt-txt') as s_txt,
                patch('app.services.im_feishu.send_image', return_value='rcpt-img') as s_img,
                patch('app.services.im_feishu.send_audio', return_value='rcpt-aud') as s_aud,
            ):
                im.deliver(db, row_id, settings=settings)
                self.assertEqual(s_txt.call_count, 1)
                self.assertEqual(s_img.call_count, 1)
                self.assertEqual(s_aud.call_count, 1)
            self.assertEqual(db.get(IMOutbound, row_id).status, 'sent')

    def test_wechat_quotes_emojis_and_text_model_switching(self):
        from app.domain.models import ProviderConfig
        from app.services.im_feishu import parse_event_rich
        from app.services.im_wechat import parse_message_rich

        # 1. WeChat quote (ref_msg) with nested image + emoji_item + link_item
        wx_quote_msg = {
            'message_type': 1,
            'from_user_id': 'u2@im.wechat',
            'message_id': 'wx-quote-1',
            'context_token': 'ctx-q',
            'item_list': [
                {
                    'type': 1,
                    'text_item': {
                        'text': '这个公式怎么推导？[微笑]',
                        'ref_msg': {
                            'title': '上一条公式',
                            'message_item': {
                                'type': 2,
                                'image_item': {'url': 'https://example.com/formula.png'},
                            },
                        },
                    },
                },
                {'type': 6, 'emoji_item': {'desc': '大笑', 'url': 'https://example.com/laugh.png'}},
                {'type': 99, 'link_item': {'title': '微积分讲义', 'url': 'https://example.com/calc'}},
            ],
        }
        parsed = parse_message_rich(wx_quote_msg)
        self.assertIsNotNone(parsed)
        self.assertIn('[引用消息: 上一条公式]', parsed['text'])
        self.assertIn('这个公式怎么推导？[微笑]', parsed['text'])
        self.assertIn('[表情: 大笑]', parsed['text'])
        self.assertIn('[链接卡片: 微积分讲义 - https://example.com/calc]', parsed['text'])
        self.assertEqual(len(parsed['media']), 2)
        self.assertEqual([m['kind'] for m in parsed['media']], ['image', 'image'])

        # Feishu sticker + post emotion
        sender = NS(sender_type='user', sender_id=NS(open_id='ou_2'))
        sticker_ev = NS(event=NS(message=NS(chat_type='p2p', message_type='sticker', message_id='fs-s1', content='{"file_key":"stk_1"}'), sender=sender))
        self.assertEqual(parse_event_rich(sticker_ev)['text'], '[表情]')
        post_ev = NS(event=NS(message=NS(chat_type='p2p', message_type='post', message_id='fs-p2', content='{"content":[[{"tag":"emotion","emoji_type":"SMILE"},{"tag":"text","text":"你好"}]]}'), sender=sender))
        self.assertIn('[表情: SMILE]', parse_event_rich(post_ev)['text'])

        # 2. Text-based model listing & switching
        engine = create_engine('sqlite://')
        Base.metadata.create_all(engine)
        db = Session(engine, expire_on_commit=False)
        self.addCleanup(engine.dispose)
        self.addCleanup(db.close)
        db.add(User(id='a', tenant_id='t', username='a', username_normalized='a', password_hash='unused'))
        db.add(Workspace(id='a', tenant_id='t', owner_user_id='a', name='a'))
        db.add(ProviderConfig(
            id='prov-ds',
            workspace_id='a',
            provider_type='deepseek_chat',
            display_name='DeepSeek',
            base_url='https://api.deepseek.com',
            enabled=True,
            remote_capability=True,
            capabilities={'default_model': 'deepseek-chat', 'discovered_model_ids': ['deepseek-chat', 'deepseek-reasoner']},
        ))
        db.add(ProviderConfig(
            id='prov-qwen',
            workspace_id='a',
            provider_type='qwen',
            display_name='通义千问',
            base_url='https://dashscope.aliyuncs.com/compatible-mode/v1',
            enabled=True,
            remote_capability=True,
            capabilities={'default_model': 'qwen-plus', 'discovered_model_ids': ['qwen-plus', 'qwen-max']},
        ))
        db.commit()

        settings = Settings(secret_provider='environment', master_key='test-master-key-for-im-channels', durable_queue_enabled=True)
        ctx_a = WorkspaceContext(Principal('a', 'a', 't', 'test'), db.get(Workspace, 'a'), frozenset({'workspace.read', 'workspace.write'}))
        from app.api.routers.im import save_config
        with patch('app.api.routers.im.feishu_listener_manager.wake'):
            save_config(FeishuConfigRequest(app_id='app', app_secret='sec'), db, ctx_a, settings)
        code = create_code(db, ctx_a, settings)['code']
        im.intake(db, 'feishu:app', 'sender-a', 'b1', f'/bind {code}')
        b_row = db.scalar(select(IMInbound.id).where(IMInbound.message_id == 'b1'))
        self.assertTrue(im.process(db, settings, b_row))

        # List models
        im.intake(db, 'feishu:app', 'sender-a', 'm-list', '/models')
        list_id = db.scalar(select(IMInbound.id).where(IMInbound.message_id == 'm-list'))
        self.assertTrue(im.process(db, settings, list_id))
        list_out = db.get(IMOutbound, list_id).text
        self.assertIn('deepseek-chat', list_out)
        self.assertIn('qwen-plus', list_out)

        # Switch via natural language
        im.intake(db, 'feishu:app', 'sender-a', 'm-sw', '切换模型 qwen-max')
        sw_id = db.scalar(select(IMInbound.id).where(IMInbound.message_id == 'm-sw'))
        self.assertTrue(im.process(db, settings, sw_id))
        self.assertIn('已切换模型为：qwen-max', db.get(IMOutbound, sw_id).text)
        binding = db.scalar(select(IMBinding).where(IMBinding.sender == 'sender-a'))
        self.assertEqual(binding.preferred_provider_id, 'prov-qwen')
        self.assertEqual(binding.preferred_model_id, 'qwen-max')

        # Subsequent _answer uses the switched model
        from app.domain.models import ChatSession

        class _FakeService:
            def __init__(self):
                self.reqs = []

            def set_execution_context(self, context):
                self.execution_context = context

            def create_session(self, *args, **kwargs):
                cs = ChatSession(id='sess-1', workspace_id='a', title='飞书 · 学习助手', session_kind='standalone', memory_enabled=False, status='active')
                db.add(cs)
                db.commit()
                return cs

            def create_stream(self, session_id, req, **kwargs):
                self.reqs.append(req)
                return iter(())

        fake_svc = _FakeService()
        im.intake(db, 'feishu:app', 'sender-a', 'm-ask', '讲一下傅里叶变换')
        ask_id = db.scalar(select(IMInbound.id).where(IMInbound.message_id == 'm-ask'))
        with patch('app.services.chat_service_factory.build_chat_service', return_value=fake_svc):
            self.assertTrue(im.process(db, settings, ask_id))
        self.assertEqual(fake_svc.reqs[0].model_id, 'qwen-max')
        self.assertEqual(fake_svc.reqs[0].provider_id, 'prov-qwen')

        # Reset to default
        im.intake(db, 'feishu:app', 'sender-a', 'm-rst', '/model default')
        rst_id = db.scalar(select(IMInbound.id).where(IMInbound.message_id == 'm-rst'))
        self.assertTrue(im.process(db, settings, rst_id))
        db.refresh(binding)
        self.assertIsNone(binding.preferred_provider_id)
        self.assertIsNone(binding.preferred_model_id)

    def test_feishu_qr_start_surfaces_registration_error_payload(self):
        settings = Settings(durable_queue_enabled=True)
        ctx_a = self.context('a')
        with patch(
            'app.services.im_feishu._post_registration',
            return_value={'error': 'rate_limited', 'error_description': 'Too many requests'},
        ):
            with self.assertRaises(AppError) as err:
                start_feishu_qr(ctx_a, settings)
        self.assertEqual(err.exception.status_code, 503)
        self.assertEqual(err.exception.code, 'feishu_qr_failed')
        self.assertIn('Too many requests', err.exception.message)

    def test_desktop_feishu_listener_starts_from_profile(self):
        import subprocess
        import tempfile

        from pytest import MonkeyPatch
        from app.services.im_feishu_manager import FeishuListenerManager

        config = NS(id='cfg-desktop', app_id='cli_desktop', updated_at=None)
        with tempfile.TemporaryDirectory() as profile:
            with (
                MonkeyPatch.context() as env,
                patch('app.services.im_feishu_manager.SessionLocal') as session,
                patch('app.services.im_feishu_manager.subprocess.Popen') as launch,
                patch.object(FeishuListenerManager, '_has_sdk', return_value=True),
            ):
                # Restoring all of os.environ drops inherited empty values from
                # Windows child processes, including Git's config value slots.
                env.setenv('LEARNGRAPH_DESKTOP_PACKAGE', 'setup')
                env.setenv('PYTHONPATH', '')
                session.return_value.__enter__.return_value.scalars.side_effect = [[config], []]
                FeishuListenerManager().reconcile_once()

            # Exercise the actual child entry point without contacting Feishu.
            command = launch.call_args.args[0]
            self.assertEqual(command[-2:], ['--config-id', config.id])
            result = subprocess.run(
                [*command, '--help'], cwd=profile, env=launch.call_args.kwargs['env'],
                capture_output=True, timeout=30,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn(b'--config-id', result.stdout)

    def test_channel_connection_status_and_reconnect(self):
        import asyncio
        import tempfile
        from pathlib import Path
        import httpx

        from app.services.im_feishu_manager import FeishuListenerManager
        from app.services.im_wechat_manager import WeChatListenerManager

        with tempfile.TemporaryDirectory() as tmp:
            settings = Settings(
                storage_root=Path(tmp),
                secret_provider='environment',
                master_key='test-master-key-for-im-channels',
                durable_queue_enabled=True,
            )
            ctx_a = self.context('a')

            # Unconfigured channels report disconnected
            fs_unconf = status(self.db, ctx_a, settings)
            wx_unconf = wechat_status(self.db, ctx_a, settings)
            self.assertEqual(fs_unconf['connection_status'], 'disconnected')
            self.assertEqual(wx_unconf['connection_status'], 'disconnected')

            # Save Feishu config and verify retrying + reconnect_feishu
            with patch('app.api.routers.im.feishu_listener_manager.wake'):
                save_config(FeishuConfigRequest(app_id='cli_status_a', app_secret='sec_a'), self.db, ctx_a, settings)

            with (
                patch(
                    'app.api.routers.im.feishu_listener_manager.get_status',
                    return_value={
                        'connection_status': 'retrying',
                        'last_error': '飞书长连接已断开（退出码 1），正在自动重试',
                        'retry_count': 2,
                        'next_retry_in': 10,
                    },
                ),
            ):
                fs_retry = status(self.db, ctx_a, settings)
                self.assertEqual(fs_retry['connection_status'], 'retrying')
                self.assertEqual(fs_retry['retry_count'], 2)
                self.assertEqual(fs_retry['next_retry_in'], 10)
                self.assertIn('自动重试', fs_retry['last_error'])

            with patch('app.api.routers.im.feishu_listener_manager.retry_now') as retry_now:
                reconnect_feishu(self.db, ctx_a, settings)
                retry_now.assert_called_once()

            # FeishuListenerManager retry_now clears backoff and sets connecting
            mgr = FeishuListenerManager()
            with patch.object(mgr, '_has_sdk', return_value=True):
                mgr._retry_at['cfg-1'] = (9999999.0, 3)
                from app.services.im_feishu_manager import _ChannelRuntimeStatus
                mgr._statuses['cfg-1'] = _ChannelRuntimeStatus(
                    status='retrying',
                    last_error='err',
                    retry_count=3,
                    next_retry_at=9999999.0,
                )
                self.assertEqual(mgr.get_status('cfg-1')['connection_status'], 'retrying')
                mgr.retry_now('cfg-1')
                self.assertNotIn('cfg-1', mgr._retry_at)
                self.assertEqual(mgr.get_status('cfg-1')['connection_status'], 'connecting')

            # WeChatListenerManager treats ConnectTimeout as retrying and ReadTimeout as connected
            wx_mgr = WeChatListenerManager()

            async def _exercise_wechat():
                stop = asyncio.Event()
                calls = 0

                class _FakeClient:
                    def __init__(self, *args, **kwargs):
                        pass

                    async def __aenter__(self):
                        return self

                    async def __aexit__(self, *args):
                        return False

                    async def post(self, *args, **kwargs):
                        nonlocal calls
                        calls += 1
                        if calls == 1:
                            raise httpx.ConnectTimeout('connect failed')
                        if calls == 2:
                            raise httpx.ReadTimeout('idle long poll')
                        stop.set()
                        raise asyncio.CancelledError()

                async def _noop_sleep(*_args, **_kwargs):
                    return None

                with (
                    patch.object(wx_mgr, '_load_config_credentials', return_value=('bot_1', 'tok', 'https://example.com', '')),
                    patch('app.services.im_wechat_manager.httpx.AsyncClient', _FakeClient),
                    patch.object(wx_mgr, '_sleep_or_retry', side_effect=_noop_sleep) as sleep_retry,
                ):
                    try:
                        await wx_mgr._poll_config('wx-cfg-1', stop)
                    except asyncio.CancelledError:
                        pass
                    self.assertEqual(sleep_retry.call_count, 1)
                    self.assertEqual(wx_mgr.get_status('wx-cfg-1')['connection_status'], 'connected')

            asyncio.run(_exercise_wechat())

            # reconnect_wechat delegates to wechat_listener_manager.retry_now when not expired
            self.db.add(
                IMChannelConfig(
                    id='wx-cfg-1',
                    provider='wechat',
                    workspace_id='a',
                    user_id='a',
                    app_id='bot_1@im.bot',
                    secret_ciphertext='x',
                    secret_algorithm='x',
                    secret_key_provider='x',
                    secret_key_version=1,
                    enabled=True,
                )
            )
            self.db.commit()
            with patch('app.api.routers.im.wechat_listener_manager.retry_now') as wx_retry:
                reconnect_wechat(self.db, ctx_a, settings)
                wx_retry.assert_called_once_with('wx-cfg-1')

    def test_wechat_format_and_feishu_markdown_payload(self):
        from app.services.im_feishu import _build_feishu_message_payload, _chunk_feishu_text, parse_event_rich
        from app.services.im_wechat import format_wechat_text

        raw_md = (
            "## 二次方程\n\n"
            "求根公式：**$x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$**\n\n"
            "| 变量 | 含义 |\n| --- | --- |\n| a | 二次项系数 |\n\n"
            "```python\nprint(1)\n```\n\n"
            "参考 [维基](https://example.com)"
        )
        wx_plain = format_wechat_text(raw_md)
        self.assertIn("【二次方程】", wx_plain)
        self.assertIn("±", wx_plain)
        self.assertIn("√(b² - 4ac)", wx_plain)
        self.assertIn("a | 二次项系数", wx_plain)
        self.assertNotIn("| --- |", wx_plain)
        self.assertIn("[python 代码]", wx_plain)
        self.assertIn("维基 (https://example.com)", wx_plain)
        self.assertNotIn("**", wx_plain)

        msg_type_md, _ = _build_feishu_message_payload("## 标题\n- 列表")
        self.assertEqual(msg_type_md, "interactive")
        msg_type_plain, _ = _build_feishu_message_payload("纯文本回答")
        self.assertEqual(msg_type_plain, "text")
        self.assertEqual(len(_chunk_feishu_text("a" * 5000, limit=3800)), 2)

        long_ev = NS(event=NS(
            message=NS(chat_type='p2p', message_type='text', message_id='m-long', content=f'{{"text":"{"字" * 9000}"}}'),
            sender=NS(sender_type='user', sender_id=NS(open_id='ou_long')),
        ))
        parsed_long = parse_event_rich(long_ev)
        self.assertIsNotNone(parsed_long)
        self.assertEqual(len(parsed_long['text']), 8000)

    def test_closed_session_recovers_and_commands_work(self):
        code = im.issue_code(self.db, self.context('a'), self.conn)
        im.intake(self.db, self.conn, 'sender-a', 'bind-1', f'/bind {code}')
        b_id = self.db.scalar(select(IMInbound.id).where(IMInbound.message_id == 'bind-1'))
        with patch.object(im, 'feishu_connection', return_value=self.conn):
            self.assertTrue(im.process(self.db, None, b_id))
            self.assertIn('/help', self.db.get(IMOutbound, b_id).text)

            # /help command
            im.intake(self.db, self.conn, 'sender-a', 'help-1', '/help')
            h_id = self.db.scalar(select(IMInbound.id).where(IMInbound.message_id == 'help-1'))
            self.assertTrue(im.process(self.db, None, h_id))
            self.assertIn('/new', self.db.get(IMOutbound, h_id).text)

            # Simulate closed web session; _target should clear session_id instead of cancelling
            binding = self.db.scalar(select(IMBinding).where(IMBinding.sender == 'sender-a'))
            closed_chat = ChatSession(
                id='closed-s1',
                workspace_id='a',
                title='飞书 · 学习助手',
                session_kind='standalone',
                memory_enabled=False,
                status='closed',
            )
            self.db.add(closed_chat)
            binding.session_id = 'closed-s1'
            self.db.commit()

            im.intake(self.db, self.conn, 'sender-a', 'ask-after-close', '继续学习')
            q_id = self.db.scalar(select(IMInbound.id).where(IMInbound.message_id == 'ask-after-close'))
            with patch.object(im, '_answer', return_value='已恢复解答') as ans:
                self.assertTrue(im.process(self.db, None, q_id))
                ans.assert_called_once()
            self.db.refresh(binding)
            self.assertIsNone(binding.session_id)
            self.assertEqual(self.db.get(IMOutbound, q_id).text, '已恢复解答')

            # /new resets session_id
            binding.session_id = 'active-s2'
            self.db.commit()
            im.intake(self.db, self.conn, 'sender-a', 'new-1', '/new')
            n_id = self.db.scalar(select(IMInbound.id).where(IMInbound.message_id == 'new-1'))
            self.assertTrue(im.process(self.db, None, n_id))
            self.db.refresh(binding)
            self.assertIsNone(binding.session_id)
            self.assertIn('已开启新对话', self.db.get(IMOutbound, n_id).text)

    def test_unbound_notice_and_html_failure_placeholder(self):
        with patch.object(im, '_send_ephemeral_notice') as notice:
            im.intake(self.db, self.conn, 'stranger-1', 'u-1', '你好')
            im.intake(self.db, self.conn, 'stranger-1', 'u-2', '/bind badcode')
            self.assertEqual(notice.call_count, 2)
            self.assertIn('尚未绑定', notice.call_args_list[0].args[3])
            self.assertIn('格式有误', notice.call_args_list[1].args[3])

        # HTML render failure replaces misleading placeholder text
        code = im.issue_code(self.db, self.context('a'), self.conn)
        im.intake(self.db, self.conn, 'sender-a', 'b-html', f'/bind {code}')
        binding = self.db.scalar(select(IMBinding).where(IMBinding.sender == 'sender-a'))
        ctx_a = self.context('a')
        row = IMInbound(connection=self.conn, workspace_id='a', message_id='m-html', binding_id=binding.id, text='hi')
        self.db.add(row)
        self.db.commit()
        settings = Settings()
        with patch('app.services.im_media.render_html_to_png', side_effect=RuntimeError('no browser')):
            cleaned, media = im._build_outbound_media(
                self.db,
                settings,
                row,
                binding,
                ctx_a,
                "示例：\n```html\n<div>hello world with enough length to render</div>\n```",
            )
        self.assertEqual(media, [])
        self.assertIn("HTML 渲染失败", cleaned)
        self.assertNotIn("HTML 内容已转为图片发送", cleaned)

    def test_im_ux_tools_web_search_placeholders_and_no_followups(self):
        from app.api.routers.im import save_config
        from app.domain.models import ChatSession
        from app.services import im_feishu
        from app.services.chat_service_factory import build_chat_service

        engine = create_engine('sqlite://')
        Base.metadata.create_all(engine)
        db = Session(engine, expire_on_commit=False)
        self.addCleanup(engine.dispose)
        self.addCleanup(db.close)
        db.add(User(id='a', tenant_id='t', username='a', username_normalized='a', password_hash='unused'))
        db.add(Workspace(id='a', tenant_id='t', owner_user_id='a', name='a'))
        db.commit()

        settings = Settings(secret_provider='environment', master_key='test-master-key-for-im-channels', durable_queue_enabled=True)
        ctx_a = WorkspaceContext(Principal('a', 'a', 't', 'test'), db.get(Workspace, 'a'), frozenset({'workspace.read', 'workspace.write'}))
        with patch('app.api.routers.im.feishu_listener_manager.wake'):
            save_config(FeishuConfigRequest(app_id='app-ux', app_secret='sec-ux'), db, ctx_a, settings)

        # 1. /bind tolerates trailing whitespace
        code = create_code(db, ctx_a, settings)['code']
        im.intake(db, 'feishu:app-ux', 'sender-ux', 'b-space', f'/bind {code}   ')
        b_id = db.scalar(select(IMInbound.id).where(IMInbound.message_id == 'b-space'))
        self.assertTrue(im.process(db, settings, b_id))
        binding = db.scalar(select(IMBinding).where(IMBinding.sender == 'sender-ux'))
        self.assertIsNotNone(binding)

        # 2. _answer enables agent_mode=True and web_search=True when search_provider is available
        captured_reqs = []
        created_sessions = []

        class _FakeSearchProv:
            available = True

        class _FakeModelProv:
            search_route = 'auto'

        class _FakeSvc:
            model_provider = _FakeModelProv()
            search_provider = _FakeSearchProv()

            def set_execution_context(self, context):
                self.execution_context = context

            def create_session(self, req, **kwargs):
                cs = ChatSession(
                    id='sess-ux-1',
                    workspace_id='a',
                    title=req.title,
                    session_kind=req.session_kind,
                    memory_enabled=req.memory_enabled,
                    context_capsule={},
                    status='active',
                )
                db.add(cs)
                db.commit()
                created_sessions.append(cs)
                return cs

            def create_stream(self, session_id, req, **kwargs):
                captured_reqs.append(req)
                return iter(())

        fake_svc = _FakeSvc()
        im.intake(db, 'feishu:app-ux', 'sender-ux', 'm-ux-1', '什么是量子纠缠？')
        m1_id = db.scalar(select(IMInbound.id).where(IMInbound.message_id == 'm-ux-1'))
        with patch('app.services.chat_service_factory.build_chat_service', return_value=fake_svc) as build_mock:
            with patch('app.services.im_feishu.send_thinking_card', return_value='om_think_1'):
                self.assertTrue(im.process(db, settings, m1_id))
        self.assertTrue(build_mock.call_args.kwargs['agent_mode'])
        self.assertEqual(build_mock.call_args.kwargs['search_route'], 'auto')
        self.assertTrue(captured_reqs[0].agent_mode)
        self.assertTrue(captured_reqs[0].web_search)
        self.assertEqual(created_sessions[0].context_capsule.get('im_channel'), 'feishu')

        # 3. Placeholder persisted in DB survives memory cache clear and updates chunk 1 on long Feishu reply
        im._FEISHU_PLACEHOLDERS.clear()
        self.assertEqual(im._pop_feishu_placeholder(m1_id, db=db), 'om_think_1')
        with patch('app.services.im_feishu.update_card_message', return_value=True) as upd_mock:
            with patch('app.services.im_feishu._tenant_token', return_value='t-tok'):
                with patch('httpx.Client.post') as post_mock:
                    post_mock.return_value = NS(status_code=200, is_success=True, json=lambda: {'code': 0, 'data': {'message_id': 'om_chunk_2'}})
                    receipt = im_feishu.send_text('sender-ux', '段' * 4000, 'n-long', app_id='app-ux', app_secret='sec-ux', placeholder_id='om_think_1')
        self.assertEqual(receipt, 'om_chunk_2')
        self.assertEqual(upd_mock.call_count, 1)
        self.assertTrue(upd_mock.call_args.args[1].startswith('[1/2]'))

        # 4. IM channel session disables suggested prompts (follow-up questions)
        chat_svc = build_chat_service(db, workspace_context=ctx_a, settings=settings, agent_mode=False, search_route='disabled')
        self.assertIsNone(chat_svc.get_suggested_prompt_batch('sess-ux-1'))
        from app.domain.schemas.chat import SuggestedPromptGenerateRequest
        with self.assertRaises(AppError) as sp_err:
            chat_svc.generate_suggested_prompts('sess-ux-1', SuggestedPromptGenerateRequest())
        self.assertEqual(sp_err.exception.code, 'suggested_prompts_disabled')

        # 5. /new archives the previous session title so sidebar doesn't stack identical names
        im.intake(db, 'feishu:app-ux', 'sender-ux', 'm-new', '/new')
        new_id = db.scalar(select(IMInbound.id).where(IMInbound.message_id == 'm-new'))
        self.assertTrue(im.process(db, settings, new_id))
        archived_chat = db.get(ChatSession, 'sess-ux-1')
        self.assertTrue(archived_chat.title.startswith('飞书 · 学习助手（'))

        # 6. Web model sync endpoint updates binding and status exposes preferred_model_id & active_reply_in_progress
        from app.api.routers.im import ImBindingModelRequest, status as feishu_status, update_feishu_binding_model
        with patch('app.api.routers.im.feishu_listener_manager.get_status', return_value={'connection_status': 'connected', 'last_error': None, 'retry_count': 0, 'next_retry_in': None}):
            res = update_feishu_binding_model(ImBindingModelRequest(provider_id='prov-1', model_id='gpt-5'), db, ctx_a, settings)
            self.assertEqual(res['preferred_provider_id'], 'prov-1')
            self.assertEqual(res['preferred_model_id'], 'gpt-5')
            st = feishu_status(db, ctx_a, settings)
            self.assertEqual(st['preferred_provider_id'], 'prov-1')
            self.assertEqual(st['preferred_model_id'], 'gpt-5')
            self.assertFalse(st['active_reply_in_progress'])

    def test_wechat_silk_voice_bubble_and_inbound_silk_decode(self):
        from pathlib import Path
        import tempfile
        from types import SimpleNamespace as NS

        from app.services import im_media, im_wechat

        db = self.db
        ctx_a = self.context('a')
        with tempfile.TemporaryDirectory() as tmp:
            settings = Settings(
                storage_root=Path(tmp),
                secret_provider='environment',
                master_key='test-master-key-for-im-channels',
                durable_queue_enabled=True,
            )
            self._assert_wechat_silk_voice_flow(db, settings, ctx_a, im_media, im_wechat, NS)

    def _assert_wechat_silk_voice_flow(self, db, settings, ctx_a, im_media, im_wechat, NS):

        # 1. synthesize_tts_audio with prefer_silk=True outputs Tencent-format SILK v3
        class _FakeTTS:
            async def stream(self, text, **kw):
                yield NS(audio=b'\x00\x00' * 12000, sample_rate=24000)

            async def close(self):
                pass

        with patch('app.services.im_media.tts_provider_for_workspace', return_value=_FakeTTS()):
            tts_out = im_media.synthesize_tts_audio(
                db,
                ctx_a,
                settings,
                text='你好，这是微信语音条测试',
                prefer_silk=True,
            )
        self.assertIsNotNone(tts_out)
        silk_bytes, filename, mime_type, duration_ms = tts_out
        self.assertEqual(filename, 'reply.silk')
        self.assertEqual(mime_type, 'audio/silk')
        self.assertTrue(silk_bytes.startswith(b'\x02#!SILK_V3'))
        self.assertGreaterEqual(duration_ms, 400)

        # 2. decode_silk_to_wav decodes both Tencent-prefixed and raw SILK_V3 payloads to WAV
        wav_from_tencent = im_media.decode_silk_to_wav(silk_bytes, sample_rate=24000)
        self.assertIsNotNone(wav_from_tencent)
        self.assertEqual(wav_from_tencent[:4], b'RIFF')
        self.assertEqual(wav_from_tencent[8:12], b'WAVE')

        wav_from_raw = im_media.decode_silk_to_wav(silk_bytes[1:], sample_rate=24000)
        self.assertIsNotNone(wav_from_raw)
        self.assertEqual(wav_from_raw[:4], b'RIFF')

        # 3. im_wechat.send_audio sends native voice_item (media_type=4, type=3) for .wav as well as .silk
        fake_uploaded = {
            'encrypt_query_param': 'enc-silk-1',
            'aes_key': 'aes-silk-1',
            'encrypt_type': 1,
        }
        with (
            patch('app.services.im_wechat._upload_media', return_value=fake_uploaded) as up_mock,
            patch('app.services.im_wechat._send_ilink_message', return_value='rcpt-voice-1') as msg_mock,
            patch('app.services.im_wechat.send_file', return_value='rcpt-file-fallback') as file_mock,
        ):
            rcpt = im_wechat.send_audio(
                'u1@im.wechat',
                wav_from_tencent,
                'reply.wav',
                'nonce-wav-1',
                duration_ms=500,
                bot_token='tok',
                context_token='ctx-1',
            )
        self.assertEqual(rcpt, 'rcpt-voice-1')
        self.assertEqual(file_mock.call_count, 0)
        self.assertEqual(up_mock.call_count, 1)
        self.assertEqual(up_mock.call_args.kwargs['media_type'], 4)
        self.assertTrue(up_mock.call_args.args[1].startswith(b'\x02#!SILK_V3'))
        sent_items = msg_mock.call_args.args[1]
        self.assertEqual(len(sent_items), 1)
        self.assertEqual(sent_items[0]['type'], 3)
        self.assertEqual(sent_items[0]['voice_item']['encode_type'], 6)
        self.assertEqual(sent_items[0]['voice_item']['sample_rate'], 24000)

        # 4. A native voice request must not silently become a file attachment.
        with (
            patch('app.services.im_wechat._upload_media') as up_mock,
            patch('app.services.im_wechat.send_file', return_value='rcpt-file-fallback') as file_mock,
        ):
            with self.assertRaises(AppError) as error:
                im_wechat.send_audio(
                    'u1@im.wechat',
                    b'not-a-valid-audio-stream',
                    'broken.wav',
                    'nonce-bad-1',
                    bot_token='tok',
                    context_token='ctx-1',
                )
        self.assertEqual(error.exception.code, 'wechat_voice_encoding_failed')
        self.assertEqual(up_mock.call_count, 0)
        self.assertEqual(file_mock.call_count, 0)

        # 5. Inbound WeChat .silk audio is decoded to WAV before calling workspace ASR
        seen_calls: list[tuple[str, str, bytes]] = []

        class _FakeASR:
            def transcribe(self, *, filename: str, mime_type: str, content: bytes):
                seen_calls.append((filename, mime_type, content))
                return NS(text='本地ASR识别出的微信语音')

        with patch('app.services.im_media.transcription_provider_for_workspace', return_value=_FakeASR()):
            transcript = im_media.transcribe_im_audio(
                db,
                ctx_a,
                settings,
                file_record=None,
                raw_bytes=silk_bytes,
                filename='wx_voice.silk',
                mime_type='audio/silk',
                idempotency_key='wx-asr-1',
                fallback_text='微信自带兜底文本',
            )
        self.assertEqual(transcript, '本地ASR识别出的微信语音')
        self.assertEqual(len(seen_calls), 1)
        self.assertEqual(seen_calls[0][0], 'wx_voice.wav')
        self.assertEqual(seen_calls[0][1], 'audio/wav')
        self.assertEqual(seen_calls[0][2][:4], b'RIFF')






