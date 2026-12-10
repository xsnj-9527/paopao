package com.deepseekbuddy.app.ui.theme

import androidx.compose.ui.graphics.Color

/**
 * 每角色一主题色：按 persona id（优先）或名字哈希，从高饱和色板稳定取色。
 * 同一角色在消息列表 / 联系人 / 聊天 / 主页 / 记忆页颜色一致。
 */
object PersonaColors {

    private val palette = listOf(
        Color(0xFFFF5A3C), // 珊瑚橙
        Color(0xFFFF2E7E), // 桃红
        Color(0xFF7C4DFF), // 紫
        Color(0xFF2979FF), // 蓝
        Color(0xFF00BFA5), // 青绿
        Color(0xFF00C853), // 绿
        Color(0xFFFF9100), // 橙
        Color(0xFFD500F9), // 品红
        Color(0xFF00B0FF), // 天蓝
        Color(0xFFFF1744), // 红
    )

    fun of(personaId: Long?, name: String = ""): Color {
        val seed = if (personaId != null && personaId > 0) personaId.toInt()
        else name.hashCode()
        val idx = ((seed % palette.size) + palette.size) % palette.size
        return palette[idx]
    }

    /** 主题色的浅底（气泡/标签/卡片底），深色模式下同样以低透明度叠加使用 */
    fun container(personaId: Long?, name: String = ""): Color =
        of(personaId, name).copy(alpha = 0.14f)
}
