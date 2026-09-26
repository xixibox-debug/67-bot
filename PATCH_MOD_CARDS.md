# Wire Components V2 mod cards

`mod_cards.py` is already in the repo.

## 1. Import in main.py (near top)

```python
from discord import app_commands, ui
from mod_cards import build_mod_action_view
```

## 2. Replace slash success responses only (Agent tools keep embeds)

### /mute
```python
        await user.timeout(delta, reason=reason)
        view = build_mod_action_view(
            "muted", user, interaction.user, time=time, reason=reason
        )
        await interaction.response.send_message(view=view)
```

### /unmute (add optional reason)
```python
async def unmute(interaction: discord.Interaction, user: discord.Member, reason: Optional[str] = "None"):
    await user.timeout(None)
    view = build_mod_action_view(
        "unmuted", user, interaction.user, reason=reason
    )
    await interaction.response.send_message(view=view)
```

### /kick /ban /unban
Replace embed blocks with:
```python
        view = build_mod_action_view("kicked", user, interaction.user, reason=reason)
        await interaction.response.send_message(view=view)
# banned / unbanned: same, use target for ban/unban
```

Colors: mute/ban/kick `#CBB100`, unmute/unban `#00CB6A`.
