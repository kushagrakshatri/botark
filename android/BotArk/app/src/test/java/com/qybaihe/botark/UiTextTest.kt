package com.qybaihe.botark

import com.qybaihe.botark.model.CreateRoomRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class UiTextTest {

    private fun ja(zh: String): String = UiText.tr(zh, isJapanese = true)
    private fun ko(zh: String): String = UiText.tr(zh, AppLanguage.KO)
    private fun en(zh: String): String = UiText.tr(zh, AppLanguage.EN)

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
    fun detectAppLanguageMapsChineseJapaneseKoreanAndDefaultsToEnglish() {
        assertEquals(AppLanguage.JA, detectAppLanguage(java.util.Locale.JAPAN))
        assertEquals(AppLanguage.JA, detectAppLanguage(java.util.Locale.forLanguageTag("ja-JP")))
        assertEquals(AppLanguage.KO, detectAppLanguage(java.util.Locale.KOREA))
        assertEquals(AppLanguage.KO, detectAppLanguage(java.util.Locale.forLanguageTag("ko-KR")))
        assertEquals(AppLanguage.ZH, detectAppLanguage(java.util.Locale.SIMPLIFIED_CHINESE))
        assertEquals(AppLanguage.ZH, detectAppLanguage(java.util.Locale.forLanguageTag("zh-CN")))
        assertEquals(AppLanguage.ZH, detectAppLanguage(java.util.Locale.forLanguageTag("zh-TW")))
        assertEquals(AppLanguage.EN, detectAppLanguage(java.util.Locale.US))
        assertEquals(AppLanguage.EN, detectAppLanguage(java.util.Locale.forLanguageTag("en-GB")))
        assertEquals(AppLanguage.EN, detectAppLanguage(java.util.Locale.FRANCE))
    }

    @Test
    fun englishRendersEnglishCopyInsteadOfChineseFallback() {
        assertEquals("Offline · 3 members", en("离线 · 3 位成员"))
        assertEquals("Decision Inbox", en("决策收件箱"))
        assertEquals("Rooms", en("协作群"))
        assertEquals("Approvals", en("审批"))
        assertEquals("Allow once", en("允许一次"))
        assertEquals("Approve", en("批准"))
        assertEquals("Turn 2/5 · 3 members", en("第 2/5 轮 · 3 位成员"))
        assertEquals("Couldn't submit decision (HTTP 500)", en("决策提交失败（HTTP 500）"))
        assertEquals("5m ago", en("5 分钟前"))
    }

    @Test
    fun englishJapaneseAndKoreanShareIdenticalPlainKeysAndRegexRules() {
        val enKeys = UiText.englishPlain.keys
        val jaKeys = UiText.plain.keys
        val koKeys = UiText.koreanPlain.keys
        assertEquals("JA plain keys drifted from EN", enKeys, jaKeys)
        assertEquals("KO plain keys drifted from EN", enKeys, koKeys)

        val enPatterns = UiText.englishRules.map { it.first.pattern }
        val jaPatterns = UiText.rules.map { it.first.pattern }
        val koPatterns = UiText.koreanRules.map { it.first.pattern }
        assertEquals("JA regex rules drifted from EN", enPatterns, jaPatterns)
        assertEquals("KO regex rules drifted from EN", enPatterns, koPatterns)
    }

    @Test
    fun newParityStringsTranslateToEnglishJapaneseAndKorean() {
        val plainSamples = listOf(
            "批准", "更新", "权限", "查看代码预览", "收起代码预览", "摘要",
            "分支自原协作群", "原协作群已不在列表中", "发送结论到主群", "发送结论到主群失败",
            "已发送到主群", "引用", "群记忆", "提示词预算", "关键决策", "产出物",
            "备注", "预设", "最大字符数", "记忆上限", "最近消息窗口", "单条消息上限",
            "紧凑", "默认", "自定义", "消息与审批", "只读"
        )
        for (zh in plainSamples) {
            val e = en(zh)
            val j = ja(zh)
            val k = ko(zh)
            assertTrue("EN should translate $zh", e != zh)
            assertTrue("JA should translate $zh", j != zh)
            assertTrue("KO should translate $zh", k != zh)
            assertTrue("KO should not equal JA for $zh", k != j)
        }
        assertEquals("Branched from Launch", en("分支自 Launch"))
        assertEquals("Launch から分岐", ja("分支自 Launch"))
        assertEquals("Launch에서 분기됨", ko("分支自 Launch"))
        assertEquals("From Claude Desktop", en("来自 Claude Desktop"))
        assertEquals("Claude Desktop から", ja("来自 Claude Desktop"))
        assertEquals("Claude Desktop에서", ko("来自 Claude Desktop"))
        assertEquals("Qwen needs your decision", en("Qwen 需要你的决策"))
        assertEquals("Qwen が判断を求めています", ja("Qwen 需要你的决策"))
        assertEquals("Qwen에 결정이 필요해요", ko("Qwen 需要你的决策"))
        assertEquals("12 messages folded", en("已折叠 12 条消息"))
        assertEquals("References (3)", en("引用（3）"))
        assertEquals("参照（3）", ja("引用（3）"))
        assertEquals("참조 (3)", ko("引用（3）"))
    }

    @Test
    fun chineseLocaleKeepsSourceCopy() {
        assertEquals("离线 · 3 位成员", UiText.tr("离线 · 3 位成员", AppLanguage.ZH))
        assertEquals("决策收件箱", UiText.tr("决策收件箱", AppLanguage.ZH))
        assertEquals("发送结论到主群", UiText.tr("发送结论到主群", AppLanguage.ZH))
    }

    @Test
    fun p1ParityStringsTranslateToEnglishJapaneseAndKorean() {
        val plainSamples = listOf(
            "该运行已结束", "停止运行失败", "导出对话", "导出对话失败", "导出对话需要连接电脑端",
            "无法打开系统分享面板", "导出 Markdown…", "导出 JSON…", "复制为 Markdown",
            "已复制 Markdown", "已复制 Markdown（内容已截断）", "内容较长，已截断导出",
            "实时运行", "停止此运行？", "已卡住", "目标已移除",
            "回复中", "等待工具", "等待审批", "重试中", "插入"
        )
        for (zh in plainSamples) {
            val e = en(zh)
            val j = ja(zh)
            val k = ko(zh)
            assertTrue("EN should translate $zh", e != zh)
            assertTrue("JA should translate $zh", j != zh)
            assertTrue("KO should translate $zh", k != zh)
            assertTrue("KO should not equal JA for $zh", k != j)
        }
        assertEquals("Live Runs", en("实时运行"))
        assertEquals("実行中のラン", ja("实时运行"))
        assertEquals("실시간 실행", ko("实时运行"))
        assertEquals("Stuck", en("已卡住"))
        assertEquals("停滞中", ja("已卡住"))
        assertEquals("멈춤", ko("已卡住"))
        assertEquals("Export Markdown…", en("导出 Markdown…"))
        assertEquals("Markdown をエクスポート…", ja("导出 Markdown…"))
        assertEquals("Markdown으로 보내기…", ko("导出 Markdown…"))
        assertEquals("Couldn't stop the run (HTTP 500)", en("停止运行失败（HTTP 500）"))
        assertEquals("実行の停止に失敗（HTTP 500）", ja("停止运行失败（HTTP 500）"))
        assertEquals("실행을 중지하지 못했어요(HTTP 500)", ko("停止运行失败（HTTP 500）"))
        assertEquals("Couldn't load prompt templates (HTTP 404)", en("获取提示词模板失败（HTTP 404）"))
        assertEquals("プロンプトテンプレートの取得に失敗（HTTP 404）", ja("获取提示词模板失败（HTTP 404）"))
        assertEquals("프롬프트 템플릿을 불러오지 못했어요(HTTP 404)", ko("获取提示词模板失败（HTTP 404）"))
        assertEquals("Couldn't export transcript (HTTP 500)", en("导出对话失败（HTTP 500）"))
        assertEquals("会話のエクスポートに失敗（HTTP 500）", ja("导出对话失败（HTTP 500）"))
        assertEquals("대화 보내기에 실패했어요(HTTP 500)", ko("导出对话失败（HTTP 500）"))
    }

    @Test
    fun englishParityCoversEveryPlainKeyWithNoChineseCharacters() {
        assertEquals(AppLanguage.EN, detectAppLanguage(java.util.Locale.US))
        val cjkRegex = Regex("[\\u4e00-\\u9fff]")
        for (key in UiText.plain.keys) {
            assertTrue("Missing englishPlain entry for key: $key", UiText.englishPlain.containsKey(key))
            val translated = UiText.tr(key, AppLanguage.EN)
            assertTrue(
                "English translation for '$key' still contains CJK characters: '$translated'",
                !cjkRegex.containsMatchIn(translated)
            )
        }
    }

    @Test
    fun teamModeAndBoardStringsTranslateCleanlyToEnglishJapaneseAndKorean() {
        val plainSamples = listOf(
            "团队", "团队看板", "主控", "待选举", "启动提案", "并行执行", "交叉评审",
            "后台执行中", "已跳过", "待定", "待解问题",
            "并行波次协作 · 同伴推选主控 · 共享团队看板",
            "自动接力讨论，按 @ 依次发言",
            "仅响应你手动 @ 提及的成员",
            "协作模式无效",
            "发送任务目标，团队将并行提案并推选主控开始协作。"
        )
        for (zh in plainSamples) {
            val e = en(zh)
            val j = ja(zh)
            val k = ko(zh)
            assertTrue("EN should translate $zh", e != zh)
            assertTrue("JA should translate $zh", j != zh)
            assertTrue("KO should translate $zh", k != zh)
            assertTrue("KO should not equal JA for $zh", k != j)
        }
        assertEquals("Team", en("团队"))
        assertEquals("Team Board", en("团队看板"))
        assertEquals("Working in bg", en("后台执行中"))
        assertEquals("Open questions", en("待解问题"))
        assertEquals("Lead: Dot", en("主控：Dot"))
        assertEquals("リード：Dot", ja("主控：Dot"))
        assertEquals("리드: Dot", ko("主控：Dot"))
        assertEquals("Working in parallel: Dot, Muse, Hark", en("并行协作中：Dot, Muse, Hark"))
        assertEquals("並列作業中：Dot, Muse, Hark", ja("并行协作中：Dot, Muse, Hark"))
        assertEquals("병렬 작업 중: Dot, Muse, Hark", ko("并行协作中：Dot, Muse, Hark"))
        assertEquals("Wave 2 · Executing", en("第 2 波 · ${en("并行执行")}"))
        assertEquals("ウェーブ 2 · 並列実行", ja("第 2 波 · ${ja("并行执行")}"))
        assertEquals("웨이브 2 · 병렬 실행", ko("第 2 波 · ${ko("并行执行")}"))
    }

    @Test
    fun unifiedHomeAndTeamBoardControlStringsTranslateAcrossLocales() {
        val plainSamples = listOf(
            "首页", "定时", "文件", "记忆", "重试", "正在同步首页内容…",
            "配对电脑端以查看统一首页", "同步设置", "暂无内容", "加载失败",
            "未连接此平台账号", "执行", "打开对话", "已开始执行",
            "加载首页内容失败", "执行任务卡片失败",
            "标记完成", "标记完成失败", "继续", "继续协作失败",
            "待核验", "待核验项", "等待你确认", "已暂停", "暂停原因"
        )
        for (zh in plainSamples) {
            val e = en(zh)
            val j = ja(zh)
            val k = ko(zh)
            assertTrue("EN should translate $zh", e != zh)
            assertTrue("JA should translate $zh", j != zh)
            assertTrue("KO should translate $zh", k != zh)
            assertTrue("KO should not equal JA for $zh", k != j)
        }
        assertEquals("Home", en("首页"))
        assertEquals("Schedules", en("定时"))
        assertEquals("Files", en("文件"))
        assertEquals("Memory", en("记忆"))
        assertEquals("Run", en("执行"))
        assertEquals("Continue", en("继续"))
        assertEquals("Mark done", en("标记完成"))
        assertEquals("Unverified", en("待核验"))
        assertEquals("Waiting for you", en("等待你确认"))
        assertEquals("Paused", en("已暂停"))
        assertEquals("Couldn't mark goal done (HTTP 500)", en("标记完成失败（HTTP 500）"))
        assertEquals("Couldn't continue goal (HTTP 503)", en("继续协作失败（HTTP 503）"))
        assertEquals("Couldn't load home surfaces (HTTP 502)", en("加载首页内容失败（HTTP 502）"))
        assertEquals("Couldn't run idea card (HTTP 400)", en("执行任务卡片失败（HTTP 400）"))
    }

    @Test
    fun richMessageAndMarkdownStringsTranslateAcrossLocales() {
        val plainSamples = listOf(
            "复制", "已复制", "打开", "打开链接", "在地图中查看",
            "Markdown 文档", "商品推荐", "购物车", "小计", "酒店推荐",
            "地点列表", "市集列表", "推荐任务", "幻灯片", "表单",
            "已提交", "请在电脑端填写", "必填", "密钥字段",
            "语音选项", "图片选项", "多选", "Google 搜索", "HTML 预览",
            "展开更多", "收起", "浏览器会话", "电脑会话", "保险库", "无纯文本预览"
        )
        for (zh in plainSamples) {
            val e = en(zh)
            val j = ja(zh)
            val k = ko(zh)
            assertTrue("EN should translate $zh", e != zh)
            assertTrue("JA should translate $zh", j != zh)
            assertTrue("KO should translate $zh", k != zh)
            assertTrue("KO should not equal JA for $zh", k != j)
        }
        assertEquals("Copy", en("复制"))
        assertEquals("Copied", en("已复制"))
        assertEquals("Submitted", en("已提交"))
        assertEquals("Needs input on desktop", en("请在电脑端填写"))
        assertEquals("Shopping results", en("商品推荐"))
        assertEquals("Hotel results", en("酒店推荐"))
        assertEquals("Google Search", en("Google 搜索"))
    }

    @Test
    fun homeRedesignAndArtifactPreviewStringsTranslateAcrossLocales() {
        val plainSamples = listOf(
            "加载文件预览失败", "执行卡片操作失败", "文件预览", "已发送给 Hark",
            "分享", "预览", "源码", "文件较大，当前展示已截断预览",
            "正在加载预览…", "二进制文件",
            "此文件暂不支持内嵌预览，可分享或使用其他应用打开。",
            "分享 / 打开方式…", "此文件需要从电脑端打开",
            "待你处理", "Hark 实时卡片", "建议与灵感", "进行中的目标与项目",
            "忽略", "点击预览文件"
        )
        for (zh in plainSamples) {
            val e = en(zh)
            val j = ja(zh)
            val k = ko(zh)
            assertTrue("EN should translate $zh", e != zh)
            assertTrue("JA should translate $zh", j != zh)
            assertTrue("KO should translate $zh", k != zh)
            assertTrue("KO should not equal JA for $zh", k != j)
        }
        assertEquals("Preview", en("预览"))
        assertEquals("Source", en("源码"))
        assertEquals("Share", en("分享"))
        assertEquals("Dismiss", en("忽略"))
        assertEquals("Needs you", en("待你处理"))
        assertEquals("Hark Live Widgets", en("Hark 实时卡片"))
        assertEquals("3 need review", en("3 项待确认"))
        assertEquals("3 件の確認待ち", ja("3 项待确认"))
        assertEquals("3건 확인 필요", ko("3 项待确认"))
        assertEquals("2 active", en("2 个运行中"))
        assertEquals("Show all 12", en("显示全部 12 项"))
        assertEquals("全 12 件を表示", ja("显示全部 12 项"))
        assertEquals("전체 12개 보기", ko("显示全部 12 项"))
        assertEquals("Couldn't load file preview (HTTP 502)", en("加载文件预览失败（HTTP 502）"))
        assertEquals("Couldn't run card action (HTTP 400)", en("执行卡片操作失败（HTTP 400）"))
    }

    @Test
    fun teamThreadsAndManagementStringsTranslateAcrossLocales() {
        val plainSamples = listOf(
            "更新置顶状态失败", "重命名会话失败", "删除会话失败", "移除智能体失败",
            "请先连接至少两位支持协作群的智能体", "名称不能为空",
            "新团队会话", "新项目", "项目", "最近会话", "更多操作",
            "用此团队开新会话", "固定为项目", "取消固定", "重命名",
            "删除会话", "重命名会话", "删除会话？", "删除",
            "置顶显示在协作群顶部「项目」区", "保存为默认团队",
            "下次点击「新团队会话」直接启用此阵容", "移除智能体…",
            "这将同时从电脑端移除。"
        )
        for (zh in plainSamples) {
            val e = en(zh)
            val j = ja(zh)
            val k = ko(zh)
            assertTrue("EN should translate $zh", e != zh)
            assertTrue("JA should translate $zh", j != zh)
            assertTrue("KO should translate $zh", k != zh)
            assertTrue("KO should not equal JA for $zh", k != j)
        }
        assertEquals("Projects", en("项目"))
        assertEquals("Recent Threads", en("最近会话"))
        assertEquals("New Team Thread · 4 agents", en("新团队会话 · 4 位智能体"))
        assertEquals("新しいチームスレッド · 4 体", ja("新团队会话 · 4 位智能体"))
        assertEquals("새 팀 스레드 · 에이전트 4개", ko("新团队会话 · 4 位智能体"))
        assertEquals("Show all 12", en("显示全部 12 个"))
        assertEquals("Remove Grok?", en("移除 Grok？"))
        assertEquals("This removes it from your Mac mini too.", en("这将同时从 Mac mini 移除。"))
        assertEquals("Couldn't delete thread (HTTP 500)", en("删除会话失败（HTTP 500）"))
        assertEquals("Couldn't remove bot (HTTP 404)", en("移除智能体失败（HTTP 404）"))
    }

    @Test
    fun harkWeatherAndInteractivePanelStringsTranslateAcrossLocales() {
        assertEquals("Weather", en("天气"))
        assertEquals("天気", ja("天气"))
        assertEquals("날씨", ko("天气"))

        assertEquals("Feels like", en("体感"))
        assertEquals("体感温度", ja("体感"))
        assertEquals("체감", ko("体感"))

        assertEquals("Sunset", en("日落"))
        assertEquals("日の入り", ja("日落"))
        assertEquals("일몰", ko("日落"))

        assertEquals("Wind", en("风速"))
        assertEquals("風速", ja("风速"))
        assertEquals("바람", ko("风速"))

        assertEquals("Humidity", en("湿度"))
        assertEquals("湿度", ja("湿度"))
        assertEquals("습도", ko("湿度"))

        assertEquals("Couldn't run panel action (HTTP 502)", en("运行面板交互失败（HTTP 502）"))
        assertEquals("パネル操作の実行に失敗（HTTP 502）", ja("运行面板交互失败（HTTP 502）"))
        assertEquals("패널 작업을 실행하지 못했어요(HTTP 502)", ko("运行面板交互失败（HTTP 502）"))

        assertEquals("Couldn't load panel stylesheet (HTTP 400)", en("加载面板样式失败（HTTP 400）"))
        assertEquals("パネルスタイルの読み込みに失敗（HTTP 400）", ja("加载面板样式失败（HTTP 400）"))
        assertEquals("패널 스타일을 불러오지 못했어요(HTTP 400)", ko("加载面板样式失败（HTTP 400）"))
    }

    @Test
    fun unifiedFeedSpacesAndGrokDotSurfaceStringsTranslateAcrossLocales() {
        val plainSamples = listOf(
            "信息流", "Muse 信息流", "Muse 灵感卡片", "灵感卡片", "重新生成",
            "编辑提示词", "编辑信息流提示词", "赞", "减少此类推荐",
            "团队讨论", "讨论信息流话题", "编辑", "Dot 长期目标", "编辑 Dot 长期目标",
            "点击设置长期目标", "暂停", "启用", "页面", "已开始重新生成信息流",
            "信息流提示词已更新", "已提交反馈", "执行信息流操作失败",
            "已启用定时任务", "已暂停定时任务", "切换定时任务失败",
            "Dot 目标已更新", "Dot 目标已清除", "更新 Dot 目标失败"
        )
        for (zh in plainSamples) {
            val e = en(zh)
            val j = ja(zh)
            val k = ko(zh)
            assertTrue("EN should translate $zh", e != zh)
            assertTrue("JA should translate $zh", j != zh)
            assertTrue("KO should translate $zh", k != zh)
            assertTrue("KO should not equal JA for $zh", k != j)
        }
        assertEquals("Saving…", en("保存中…"))
        assertEquals("保存中…", ja("保存中…"))
        assertEquals("저장 중…", ko("保存中…"))
        assertEquals("Feed", en("信息流"))
        assertEquals("フィード", ja("信息流"))
        assertEquals("피드", ko("信息流"))
        assertEquals("Discuss with Team", en("团队讨论"))
        assertEquals("Page", en("页面"))
        assertEquals("Pause", en("暂停"))
        assertEquals("Enable", en("启用"))
        assertEquals("Couldn't run feed action (HTTP 502)", en("执行信息流操作失败（HTTP 502）"))
        assertEquals("フィード操作の実行に失敗（HTTP 502）", ja("执行信息流操作失败（HTTP 502）"))
        assertEquals("피드 작업을 실행하지 못했어요(HTTP 502)", ko("执行信息流操作失败（HTTP 502）"))
        assertEquals("Couldn't toggle schedule (HTTP 500)", en("切换定时任务失败（HTTP 500）"))
        assertEquals("Couldn't update Dot goal (HTTP 400)", en("更新 Dot 目标失败（HTTP 400）"))
    }
}
