package com.qybaihe.botark

import com.qybaihe.botark.model.CreateRoomRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class UiTextTest {

    private fun ja(zh: String): String = UiText.tr(zh, isJapanese = true)
    private fun ko(zh: String): String = UiText.tr(zh, AppLanguage.KO)

    @Test
    fun roomMemberCountRulesPreferSpecificPatternsOverGenericFallback() {
        // RoomsScreen.kt:477 — running room subtitle
        assertEquals("第 2/5 ラウンド · 3 名のメンバー", ja("第 2/5 轮 · 3 位成员"))
        // RoomsScreen.kt:479 — connected host subtitle
        assertEquals("MacBook Pro · 4 名のメンバー", ja("MacBook Pro · 4 位成员"))
        // RoomsScreen.kt:480 — offline room subtitle
        assertEquals("オフライン · 3 名のメンバー", ja("离线 · 3 位成员"))
        // RoomsScreen.kt:1209 — member picker label
        assertEquals(
            "2〜6 名のメンバーを選択",
            ja("选择 ${CreateRoomRequest.MIN_MEMBERS}–${CreateRoomRequest.MAX_MEMBERS} 位成员")
        )
        // BotArkViewModel.kt:173 — dynamic range validation + plain-map entry
        assertEquals("2〜4 名のメンバーを選択してください", ja("请选择 2–4 位成员"))
        assertEquals("2〜6名のメンバーを選択してください", ja("请选择 2–6 位成员"))
        // RoomsScreen.kt:362 — generic count fallback still applies
        assertEquals("3 名のメンバー", ja("3 位成员"))
    }

    @Test
    fun decisionInboxAndApprovalStringsTranslateToJapanese() {
        assertEquals("判断インボックス", ja("决策收件箱"))
        assertEquals("未処理の判断はありません", ja("暂无待处理决策"))
        assertEquals("すでに処理済みです", ja("已被处理"))
        assertEquals("期限切れです", ja("已过期"))
        assertEquals("たった今", ja("刚刚"))
        assertEquals("5 分前", ja("5 分钟前"))
        assertEquals("2 時間前", ja("2 小时前"))
        assertEquals("1 日前", ja("1 天前"))
        assertEquals("1回だけ許可", ja("允许一次"))
        assertEquals("今回のタスクでは許可", ja("本次任务允许"))
        assertEquals("常に許可", ja("始终允许"))
        assertEquals("常に拒否", ja("始终拒绝"))
        assertEquals("確認", ja("確認"))
        assertEquals("判断の送信に失敗（HTTP 500）", ja("决策提交失败（HTTP 500）"))
        assertEquals("処理済み · 1回だけ許可", ja("已处理 · 1回だけ許可"))
    }

    @Test
    fun nonJapaneseLocaleKeepsChineseSource() {
        assertEquals("离线 · 3 位成员", UiText.tr("离线 · 3 位成员", isJapanese = false))
        assertEquals("决策收件箱", UiText.tr("决策收件箱", isJapanese = false))
    }

    @Test
    fun roomMemberCountRulesTranslateToKorean() {
        assertEquals("턴 2/5 · 멤버 3명", ko("第 2/5 轮 · 3 位成员"))
        assertEquals("MacBook Pro · 멤버 4명", ko("MacBook Pro · 4 位成员"))
        assertEquals("오프라인 · 멤버 3명", ko("离线 · 3 位成员"))
        assertEquals(
            "멤버 ${CreateRoomRequest.MIN_MEMBERS}–${CreateRoomRequest.MAX_MEMBERS}명 선택",
            ko("选择 ${CreateRoomRequest.MIN_MEMBERS}–${CreateRoomRequest.MAX_MEMBERS} 位成员")
        )
        assertEquals("멤버 2–4명을 선택해 주세요", ko("请选择 2–4 位成员"))
        assertEquals("멤버 2–6명을 선택해 주세요", ko("请选择 2–6 位成员"))
        assertEquals("멤버 3명", ko("3 位成员"))
    }

    @Test
    fun decisionInboxAndApprovalStringsTranslateToKorean() {
        assertEquals("결정 보관함", ko("决策收件箱"))
        assertEquals("대기 중인 결정이 없어요", ko("暂无待处理决策"))
        assertEquals("이미 처리됨", ko("已被处理"))
        assertEquals("만료됨", ko("已过期"))
        assertEquals("방금", ko("刚刚"))
        assertEquals("5분 전", ko("5 分钟前"))
        assertEquals("2시간 전", ko("2 小时前"))
        assertEquals("1일 전", ko("1 天前"))
        assertEquals("한 번만 허용", ko("允许一次"))
        assertEquals("이 작업에 허용", ko("本次任务允许"))
        assertEquals("항상 허용", ko("始终允许"))
        assertEquals("항상 거부", ko("始终拒绝"))
        assertEquals("확인", ko("确认"))
        assertEquals("결정을 제출하지 못했어요(HTTP 500)", ko("决策提交失败（HTTP 500）"))
        assertEquals("처리됨 · 한 번만 허용", ko("已处理 · 한 번만 허용"))
        assertEquals("대화방", ko("协作群"))
        assertEquals("승인", ko("审批"))
        assertEquals("스캔하여 페어링", ko("扫码配对"))
    }

    @Test
    fun koreanAndJapaneseCoverTheSameSourceKeys() {
        val samples = listOf(
            "协作群", "审批", "同步", "对话", "关闭", "取消", "允许一次",
            "决策收件箱", "管理员调度", "扫码配对", "个人智能体", "离线只读"
        )
        for (zh in samples) {
            val japanese = ja(zh)
            val korean = ko(zh)
            assertEquals("Japanese should translate $zh", true, japanese != zh)
            assertEquals("Korean should translate $zh", true, korean != zh)
            assertEquals("Korean should not keep Japanese $zh", true, korean != japanese)
        }
    }

    @Test
    fun dsBotSecretCardStringsTranslateToJapaneseAndKorean() {
        assertEquals("すべての Bot", ja("所有 Bot"))
        assertEquals("모든 Bot", ko("所有 Bot"))
        assertEquals("Chief に NAS_PASSWORD の使用を許可しますか？", ja("允许 Chief 使用 NAS_PASSWORD？"))
        assertEquals("Chief이(가) NAS_PASSWORD을(를) 사용하도록 허용할까요?", ko("允许 Chief 使用 NAS_PASSWORD？"))
        assertEquals("Chief がキーを必要としています", ja("Chief 需要一个密钥"))
        assertEquals("Chief에 키가 필요해요", ko("Chief 需要一个密钥"))
        assertEquals("NAS_PASSWORD の値", ja("NAS_PASSWORD 的值"))
        assertEquals("NAS_PASSWORD 값", ko("NAS_PASSWORD 的值"))
        assertEquals("Chief のみ", ja("仅限 Chief"))
        assertEquals("Chief만", ko("仅限 Chief"))
        assertEquals("少なくとも 4 文字必要です。", ja("至少需要 4 个字符。"))
        assertEquals("최소 4자 이상이어야 해요.", ko("至少需要 4 个字符。"))
        assertEquals("1回だけ提供", ja("单次提供"))
        assertEquals("한 번만 제공", ko("单次提供"))
        assertEquals("ファイルに保存", ja("保存到文件"))
        assertEquals("파일에 저장", ko("保存到文件"))
        val fallbackNotice = "请在电脑端 BotArk 或 DS Bot 客户端中安全填写；密钥不会作为聊天消息发送。"
        val readOnlyNotice = "DS Bot 当前为只读模式，请在 DS Bot 原生客户端中处理此卡片。"
        assertTrue(ja(fallbackNotice) != fallbackNotice)
        assertTrue(ko(fallbackNotice) != fallbackNotice)
        assertTrue(ja(fallbackNotice) != ko(fallbackNotice))
        assertTrue(ja(readOnlyNotice) != readOnlyNotice)
        assertTrue(ko(readOnlyNotice) != readOnlyNotice)
        assertTrue(ja(readOnlyNotice) != ko(readOnlyNotice))
    }

    @Test
    fun detectAppLanguageMapsJapaneseAndKoreanTags() {
        assertEquals(AppLanguage.JA, detectAppLanguage(java.util.Locale.JAPAN))
        assertEquals(AppLanguage.KO, detectAppLanguage(java.util.Locale.KOREA))
        assertEquals(AppLanguage.KO, detectAppLanguage(java.util.Locale.forLanguageTag("ko-KR")))
        assertEquals(AppLanguage.ZH, detectAppLanguage(java.util.Locale.SIMPLIFIED_CHINESE))
        assertEquals(AppLanguage.ZH, detectAppLanguage(java.util.Locale.US))
    }

    @Test
    fun chineseAndUnknownLocalesKeepSourceCopy() {
        assertEquals("离线 · 3 位成员", UiText.tr("离线 · 3 位成员", AppLanguage.ZH))
        assertEquals("决策收件箱", UiText.tr("决策收件箱", AppLanguage.ZH))
    }
}
