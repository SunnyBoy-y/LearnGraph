from app.prompts.channel_ui import channel_card_plaintext


def test_channel_summary_keeps_measurements_without_executing_conditional_actions():
    text = channel_card_plaintext('前文\n<card title="读书进度"><progress value="8" total="12"/>'
        '<trend labels="1月|2月" values="3|5" unit="本"/><step title="回顾">内容</step>'
        '<when test="{ok}">已保存</when><choice label="计划" options="周一|周末"/>'
        '<button action="ledger.save">保存</button></card>\n后文')
    assert all(s in text for s in ("前文", "8/12", "1月：3本", "2月：5本", "回顾", "周一|周末", "确认", "后文"))
    assert "保存" not in text and "ledger.save" not in text
