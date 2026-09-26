"""Components V2 moderation action cards for slash commands only.
Agent tool responses stay on classic embeds.
"""
import discord
from discord import ui

MOD_THUMB = {
    "mute": "https://cdn.discordapp.com/attachments/1522938944042565716/1553428662131494962/mute.png",
    "unmute": "https://cdn.discordapp.com/attachments/1522938944042565716/1553428661862924298/unmute_green.png",
    "ban": "https://cdn.discordapp.com/attachments/1522938944042565716/1553431893658173510/warn_yellow.png",
    "unban": "https://cdn.discordapp.com/attachments/1522938944042565716/1553431893985198190/unmute_green_1.png",
    "kick": "https://cdn.discordapp.com/attachments/1522938944042565716/1553433649607614464/warn_yellow_1.png",
}
MOD_ACCENT = {
    "mute": 0xCBB100,
    "unmute": 0x00CB6A,
    "ban": 0xCBB100,
    "unban": 0x00CB6A,
    "kick": 0xCBB100,
}


def build_mod_action_view(
    action: str,
    target,
    commander: discord.abc.User,
    *,
    time: str = None,
    reason: str = "None",
) -> ui.LayoutView:
    mention = getattr(target, "mention", None) or f"<@{getattr(target, 'id', '?')}>"
    cmd_mention = getattr(commander, "mention", None) or f"<@{getattr(commander, 'id', '?')}>"
    reason = reason if reason not in (None, "") else "None"
    title = f"**{mention} has been {action}.**"
    if action == "muted" and time is not None:
        body = f"Time: {time}\nReason: {reason}\nCommander: {cmd_mention}"
    else:
        body = f"Reason: {reason}\nCommander: {cmd_mention}"
    key = {
        "muted": "mute",
        "unmuted": "unmute",
        "banned": "ban",
        "unbanned": "unban",
        "kicked": "kick",
    }.get(action, "mute")
    view = ui.LayoutView()
    view.add_item(
        ui.Container(
            ui.Section(
                ui.TextDisplay(title),
                ui.TextDisplay(body),
                accessory=ui.Thumbnail(MOD_THUMB[key]),
            ),
            accent_colour=MOD_ACCENT[key],
        )
    )
    return view
