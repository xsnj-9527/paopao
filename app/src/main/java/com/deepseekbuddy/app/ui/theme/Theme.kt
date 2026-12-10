package com.deepseekbuddy.app.ui.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * 泡泡设计系统（UI 重构定稿）：
 * 暖奶油底 + 珊瑚橙高饱和主色、大胆高对比；深色为真黑底。
 * 圆角刻度：气泡 22 / 卡片 26 / 按钮全圆。
 */

val Coral = Color(0xFFFF5A3C)
val CoralDeep = Color(0xFFE63E22)
val Peach = Color(0xFFFFB59E)
val Cream = Color(0xFFFFF6EC)
val Ink = Color(0xFF221612)
val InkSoft = Color(0xFF8A7368)
val LineSoft = Color(0xFFF3E2D3)

private val LightColors = lightColorScheme(
    primary = Coral,
    onPrimary = Color.White,
    primaryContainer = Color(0xFFFFE3D9),
    onPrimaryContainer = Color(0xFF7A1E0A),
    secondary = Color(0xFFFF8A5C),
    onSecondary = Color.White,
    secondaryContainer = Color(0xFFFFEBDD),
    onSecondaryContainer = Color(0xFF6B2E12),
    tertiary = Color(0xFF2EC4B6),
    onTertiary = Color.White,
    tertiaryContainer = Color(0xFFD7F5F0),
    onTertiaryContainer = Color(0xFF0B4A44),
    background = Cream,
    onBackground = Ink,
    surface = Color.White,
    onSurface = Ink,
    surfaceVariant = Color(0xFFFFEFE2),
    onSurfaceVariant = InkSoft,
    surfaceContainer = Color(0xFFFFF1E4),
    surfaceContainerLow = Color(0xFFFFF8F0),
    surfaceContainerHigh = Color(0xFFFFE9D8),
    outline = Color(0xFFE5CBB6),
    outlineVariant = LineSoft,
    error = Color(0xFFD92D20),
    onError = Color.White,
    errorContainer = Color(0xFFFFE0DB),
    onErrorContainer = Color(0xFF7A1208),
)

private val DarkColors = darkColorScheme(
    primary = Color(0xFFFF7A5C),
    onPrimary = Color(0xFF2B0D05),
    primaryContainer = Color(0xFF5C2012),
    onPrimaryContainer = Color(0xFFFFD9CC),
    secondary = Color(0xFFFFA37E),
    onSecondary = Color(0xFF331407),
    secondaryContainer = Color(0xFF4A2817),
    onSecondaryContainer = Color(0xFFFFE0CF),
    tertiary = Color(0xFF4FE0CF),
    onTertiary = Color(0xFF06302B),
    tertiaryContainer = Color(0xFF11463F),
    onTertiaryContainer = Color(0xFFC9F5EE),
    background = Color(0xFF000000),
    onBackground = Color(0xFFFFF3E8),
    surface = Color(0xFF14100E),
    onSurface = Color(0xFFFFF3E8),
    surfaceVariant = Color(0xFF241B16),
    onSurfaceVariant = Color(0xFFC4A995),
    surfaceContainer = Color(0xFF1B1411),
    surfaceContainerLow = Color(0xFF100C0A),
    surfaceContainerHigh = Color(0xFF2A1F19),
    outline = Color(0xFF57453A),
    outlineVariant = Color(0xFF33271F),
    error = Color(0xFFFF6B5E),
    onError = Color(0xFF330B07),
    errorContainer = Color(0xFF5C1710),
    onErrorContainer = Color(0xFFFFDAD4),
)

private val BubbleTypography = Typography(
    displaySmall = TextStyle(fontSize = 32.sp, lineHeight = 38.sp, fontWeight = FontWeight.ExtraBold),
    headlineMedium = TextStyle(fontSize = 26.sp, lineHeight = 32.sp, fontWeight = FontWeight.ExtraBold),
    headlineSmall = TextStyle(fontSize = 22.sp, lineHeight = 28.sp, fontWeight = FontWeight.Bold),
    titleLarge = TextStyle(fontSize = 20.sp, lineHeight = 26.sp, fontWeight = FontWeight.Bold),
    titleMedium = TextStyle(fontSize = 16.sp, lineHeight = 22.sp, fontWeight = FontWeight.Bold),
    titleSmall = TextStyle(fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Bold),
    bodyLarge = TextStyle(fontSize = 16.sp, lineHeight = 24.sp),
    bodyMedium = TextStyle(fontSize = 15.sp, lineHeight = 22.sp),
    bodySmall = TextStyle(fontSize = 13.sp, lineHeight = 18.sp),
    labelLarge = TextStyle(fontSize = 14.sp, lineHeight = 18.sp, fontWeight = FontWeight.Bold),
    labelMedium = TextStyle(fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.Bold),
    labelSmall = TextStyle(fontSize = 11.sp, lineHeight = 14.sp, fontWeight = FontWeight.Medium),
)

/** 圆角刻度：extraSmall 标签 / small 工具卡 / medium 气泡22 / large 卡片26 / extraLarge 全圆 */
private val BubbleShapes = Shapes(
    extraSmall = RoundedCornerShape(10.dp),
    small = RoundedCornerShape(16.dp),
    medium = RoundedCornerShape(22.dp),
    large = RoundedCornerShape(26.dp),
    extraLarge = RoundedCornerShape(50),
)

@Composable
fun DeepSeekBuddyTheme(
    themeMode: String = "system",
    content: @Composable () -> Unit,
) {
    val darkTheme = when (themeMode) {
        "light" -> false
        "dark" -> true
        else -> isSystemInDarkTheme()
    }
    MaterialTheme(
        colorScheme = if (darkTheme) DarkColors else LightColors,
        typography = BubbleTypography,
        shapes = BubbleShapes,
        content = content,
    )
}
