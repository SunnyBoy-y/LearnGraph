import base64
import json
import unittest
from unittest.mock import patch

import httpx

from app.core.errors import AppError
from app.services import im_feishu, im_wechat


class TestFileTransfer(unittest.TestCase):
    def client(self, module, handler):
        client_class = httpx.Client
        return patch.object(module.httpx, "Client", side_effect=lambda **kwargs: client_class(
            transport=httpx.MockTransport(handler), **kwargs
        ))

    def test_wechat_file_can_be_decrypted_and_keeps_its_name(self):
        content = b"hello from LearnGraph"
        requests = []

        def handle(request):
            requests.append(request)
            if request.url.path.endswith("/getuploadurl"):
                return httpx.Response(200, json={"upload_param": "a+b/="})
            if request.url.path.endswith("/upload"):
                return httpx.Response(200, headers={"x-encrypted-param": "download-ref"})
            return httpx.Response(200, json={"ret": 0})

        with self.client(im_wechat, handle):
            receipt = im_wechat.send_file("user", content, "报告.xlsx", "nonce", bot_token="bot", context_token="ctx")
        self.assertEqual(receipt, "nonce")
        ticket = json.loads(requests[0].content)
        self.assertEqual(ticket["media_type"], 3)
        self.assertEqual(requests[1].url.host, "novac2c.cdn.weixin.qq.com")
        self.assertEqual(requests[1].url.params["encrypted_query_param"], "a+b/=")
        self.assertNotIn("authorization", requests[1].headers)
        item = json.loads(requests[2].content)["msg"]["item_list"][0]
        self.assertEqual(item["type"], 4)
        self.assertEqual(item["file_item"]["file_name"], "报告.xlsx")
        media = item["file_item"]["media"]
        self.assertEqual(media["encrypt_query_param"], "download-ref")
        self.assertEqual(base64.b64decode(media["aes_key"]).decode(), ticket["aeskey"])
        self.assertEqual(im_wechat._aes_ecb_decrypt(requests[1].content, bytes.fromhex(ticket["aeskey"])), content)

    def test_wechat_does_not_send_with_an_upload_only_reference(self):
        paths = []

        def handle(request):
            paths.append(request.url.path)
            if request.url.path.endswith("getuploadurl"):
                return httpx.Response(200, json={"upload_full_url": "https://novac2c.cdn.weixin.qq.com/c2c/upload"})
            return httpx.Response(200)

        with self.client(im_wechat, handle), self.assertRaises(AppError) as error:
            im_wechat.send_file("user", b"file", "a.txt", "nonce", bot_token="bot", context_token="ctx")
        self.assertEqual(error.exception.status_code, 503)
        self.assertEqual(len(paths), 2)

    def test_feishu_uploads_office_file_then_sends_file_key(self):
        requests = []

        def handle(request):
            requests.append(request)
            if request.url.path.endswith("/internal"):
                return httpx.Response(200, json={"code": 0, "tenant_access_token": "tenant"})
            if request.url.path.endswith("/files"):
                return httpx.Response(200, json={"code": 0, "data": {"file_key": "attachment"}})
            return httpx.Response(200, json={"code": 0, "data": {"message_id": "receipt"}})

        with self.client(im_feishu, handle):
            receipt = im_feishu.send_file("user", b"office-data", "报告.xlsx", "nonce", app_id="app", app_secret="secret", domain="lark")
        self.assertEqual(receipt, "receipt")
        self.assertEqual(requests[1].url.host, "open.larksuite.com")
        self.assertIn(b'name="file_type"\r\n\r\nstream', requests[1].content)
        self.assertIn('filename="报告.xlsx"'.encode(), requests[1].content)
        self.assertIn(b"office-data", requests[1].content)
        payload = json.loads(requests[2].content)
        self.assertEqual(payload["uuid"], "nonce")
        self.assertEqual(payload["msg_type"], "file")
        self.assertEqual(json.loads(payload["content"]), {"file_key": "attachment"})

    def test_feishu_rejects_empty_or_oversize_file_locally(self):
        with patch.object(im_feishu, "MAX_MESSAGE_FILE_BYTES", 4), patch.object(im_feishu.httpx, "Client") as client:
            for content, status in [(b"", 422), (b"12345", 413)]:
                with self.subTest(status=status), self.assertRaises(AppError) as error:
                    im_feishu.send_file("user", content, "a.txt", "nonce")
                self.assertEqual(error.exception.status_code, status)
            client.assert_not_called()
