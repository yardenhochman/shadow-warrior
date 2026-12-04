# Voice bank

Short real recordings for tuning the SHOUT detector without shouting: shouts and yells, speech (single words,
conversation, oratory, humming), crowds and applause/cheering. Used by the simulator's Shout pad ("Recorded
voices") and by the offline replay tools (`brain-rs/docs/SOUND.md`, "Voice bank"; results in
`brain-rs/docs/VOICE_BANK.md`).

The audio is not in git. `./fetch.sh` downloads the sources from Wikimedia Commons into `raw/` and cuts the
clips listed in `manifest.tsv` into `clips/<id>.wav` (16-bit mono 48 kHz, -20 dBFS RMS, peaks below -1 dBFS).
Needs `curl` and `ffmpeg`. Add a clip: append a row (id prefixed by its class; start and duration in seconds,
`-` = to the end) with a CC0, CC BY or public-domain source, then run `./fetch.sh`.

`voice` is a rough label from the pitch the front-end measures and the source description (male, female,
high = high-pitched scream of unknown speaker, group), not verified.

## Attribution

All sources are on Wikimedia Commons under the licence shown (CC0, public domain, or CC BY: credit the author,
link the licence). Clips are trimmed and level-normalised.

| clip | class | source | author | licence |
| --- | --- | --- | --- | --- |
| shout_wilhelm | shout | [Wilhelm Scream.ogg](https://commons.wikimedia.org/wiki/File:Wilhelm_Scream.ogg) (0+1.6 s) | likely Sheb Wooley | CC0 |
| shout_cri_wilhelm | shout | [Cri Wilhelm (Joseph SARDIN).wav](https://commons.wikimedia.org/wiki/File:Cri_Wilhelm_(Joseph_SARDIN).wav) (0+1.1 s) | Joseph SARDIN | CC0 |
| shout_ahhh | shout | [UncleSigmund - ahhh (cc0) (freesound).mp3](https://commons.wikimedia.org/wiki/File:UncleSigmund_-_ahhh_(cc0)_(freesound).mp3) (0+2.6 s) | UncleSigmund | CC0 |
| shout_demonic_woman | shout | [Nick121087 - Demonic Woman Scream (cc0) (freesound).mp3](https://commons.wikimedia.org/wiki/File:Nick121087_-_Demonic_Woman_Scream_(cc0)_(freesound).mp3) (0+3.5 s) | nick121087 | CC0 |
| shout_now_screaming | shout | [NOW screaming.ogg](https://commons.wikimedia.org/wiki/File:NOW_screaming.ogg) (0+4.2 s) | Ranch9613 | CC0 |
| shout_whoot | shout | [Whoot sound.ogg](https://commons.wikimedia.org/wiki/File:Whoot_sound.ogg) (0.2+0.8 s) | MJL | Public domain |
| shout_wapp_scream | shout | [WAPP-Scream.wav](https://commons.wikimedia.org/wiki/File:WAPP-Scream.wav) (0+0.9 s) | Dued1 | CC0 |
| shout_wapp_cheer | shout | [WAPP-Cheer.wav](https://commons.wikimedia.org/wiki/File:WAPP-Cheer.wav) (0+0.8 s) | Dued1 | CC0 |
| shout_alligator_a | shout | [VOXScrm Man eaten by alligator; screams (Wilhelm CS USC).wav](https://commons.wikimedia.org/wiki/File:VOXScrm_Man_eaten_by_alligator;_screams_(Wilhelm_CS_USC).wav) (1.3+2.4 s) | Sheb Wooley | CC0 |
| shout_alligator_b | shout | [VOXScrm Man eaten by alligator; screams (Wilhelm CS USC).wav](https://commons.wikimedia.org/wiki/File:VOXScrm_Man_eaten_by_alligator;_screams_(Wilhelm_CS_USC).wav) (6.6+4.0 s) | Sheb Wooley | CC0 |
| shout_fire_theater | shout | [En-us-shouting fire in a crowded theater.oga](https://commons.wikimedia.org/wiki/File:En-us-shouting_fire_in_a_crowded_theater.oga) (0+2.0 s) | Paul2520 | CC0 |
| shout_grunts | shout | [Male grunts jumps.ogg](https://commons.wikimedia.org/wiki/File:Male_grunts_jumps.ogg) (0+5.0 s) | stilgar | Public domain |
| shout_chant | shout | [Jin-jiyan-azadi-2024.ogg](https://commons.wikimedia.org/wiki/File:Jin-jiyan-azadi-2024.ogg) (0+2.7 s) | Kaethe17 | CC BY 4.0 |
| shout_carnival | shout | [Street parade carnival people yelling kamelle kamelle.ogg](https://commons.wikimedia.org/wiki/File:Street_parade_carnival_people_yelling_kamelle_kamelle.ogg) (20+5 s) | stephan | Public domain |
| shout_can_you_hear | shout | [Can you hear me now.ogg](https://commons.wikimedia.org/wiki/File:Can_you_hear_me_now.ogg) (2.0+3.9 s) | charaito | Public domain |
| speech_word_shout | speech | [LL-Q1860 (eng)-Grendelkhan-shout.wav](https://commons.wikimedia.org/wiki/File:LL-Q1860_(eng)-Grendelkhan-shout.wav) (0+0.7 s) | Speaker: Grendelkhan | CC0 |
| speech_word_yelling | speech | [LL-Q1860 (eng)-Grendelkhan-yelling.wav](https://commons.wikimedia.org/wiki/File:LL-Q1860_(eng)-Grendelkhan-yelling.wav) (0+0.8 s) | Speaker: Grendelkhan | CC0 |
| speech_word_yelling2 | speech | [LL-Q1860 (eng)-Wodencafe-yelling.wav](https://commons.wikimedia.org/wiki/File:LL-Q1860_(eng)-Wodencafe-yelling.wav) (0+0.8 s) | Speaker: Wodencafe | CC0 |
| speech_word_yell | speech | [LL-Q7979-Soundguys-yell.wav](https://commons.wikimedia.org/wiki/File:LL-Q7979-Soundguys-yell.wav) (0+0.9 s) | Speaker: Soundguys | CC0 |
| speech_oratory_a | speech | [Women's rights are human rights and women's rights are human rights once and for all (with applause).ogg](https://commons.wikimedia.org/wiki/File:Women%27s_rights_are_human_rights_and_women%27s_rights_are_human_rights_once_and_for_all_(with_applause).ogg) (0+5 s) | White House Television crew | Public domain |
| speech_oratory_b | speech | [Women's rights are human rights and women's rights are human rights once and for all (with applause).ogg](https://commons.wikimedia.org/wiki/File:Women%27s_rights_are_human_rights_and_women%27s_rights_are_human_rights_once_and_for_all_(with_applause).ogg) (5+2 s) | White House Television crew | Public domain |
| cheer_speech_applause | cheer | [Women's rights are human rights and women's rights are human rights once and for all (with applause).ogg](https://commons.wikimedia.org/wiki/File:Women%27s_rights_are_human_rights_and_women%27s_rights_are_human_rights_once_and_for_all_(with_applause).ogg) (7.5+6 s) | White House Television crew | Public domain |
| speech_conversation_a | speech | [A conversation with Randy Olson.ogg](https://commons.wikimedia.org/wiki/File:A_conversation_with_Randy_Olson.ogg) (0.2+5 s) | USFWS | Public domain |
| speech_conversation_b | speech | [A conversation with Randy Olson.ogg](https://commons.wikimedia.org/wiki/File:A_conversation_with_Randy_Olson.ogg) (8.5+5 s) | USFWS | Public domain |
| speech_kyoto_a | speech | [Kyoto women conversation in 1964.ogg](https://commons.wikimedia.org/wiki/File:Kyoto_women_conversation_in_1964.ogg) (3+5 s) | 国立国語研究所（上村幸雄、徳川宗賢） | CC BY 4.0 |
| speech_kyoto_b | speech | [Kyoto women conversation in 1964.ogg](https://commons.wikimedia.org/wiki/File:Kyoto_women_conversation_in_1964.ogg) (9+5 s) | 国立国語研究所（上村幸雄、徳川宗賢） | CC BY 4.0 |
| speech_humming | speech | [Woman humming a nondescript tune.wav](https://commons.wikimedia.org/wiki/File:Woman_humming_a_nondescript_tune.wav) (1+5 s) | PSsoundproject | CC0 |
| speech_fdr | speech | [Americanism (Franklin D. Roosevelt).ogg](https://commons.wikimedia.org/wiki/File:Americanism_(Franklin_D._Roosevelt).ogg) (5+5 s) | Franklin Delano Roosevelt | Public domain |
| crowd_unfa | crowd | [211146 unfa another-crowd.flac](https://commons.wikimedia.org/wiki/File:211146_unfa_another-crowd.flac) (10+6 s) | unfa | CC0 |
| crowd_large | crowd | [360703 eguobyte large-crowd-medium-distance-stereo.wav](https://commons.wikimedia.org/wiki/File:360703_eguobyte_large-crowd-medium-distance-stereo.wav) (10+6 s) | eguobyte | CC0 |
| crowd_cafeteria | crowd | [High school cafeteria.ogg](https://commons.wikimedia.org/wiki/File:High_school_cafeteria.ogg) (10+6 s) | aradlaw | Public domain |
| crowd_discussion | crowd | [Group discussion 1.ogg](https://commons.wikimedia.org/wiki/File:Group_discussion_1.ogg) (2+6 s) | ezwa | Public domain |
| crowd_festival | crowd | [Festival concert people crowd.ogg](https://commons.wikimedia.org/wiki/File:Festival_concert_people_crowd.ogg) (10+6 s) | stephan | Public domain |
| crowd_laughter | crowd | [72843 lonemonk approx-800-laughter-only-1.wav](https://commons.wikimedia.org/wiki/File:72843_lonemonk_approx-800-laughter-only-1.wav) (2+6 s) | lonemonk on freesound.org | CC BY 3.0 |
| crowd_pool_children | crowd | [Indoor swimming pool children.ogg](https://commons.wikimedia.org/wiki/File:Indoor_swimming_pool_children.ogg) (10+6 s) | stephan | Public domain |
| cheer_applause_short | cheer | [277021 sandermotions applause-2.wav](https://commons.wikimedia.org/wiki/File:277021_sandermotions_applause-2.wav) (0.8+5 s) | Sandermotions | CC0 |
| cheer_applause | cheer | [Applause i.ogg](https://commons.wikimedia.org/wiki/File:Applause_i.ogg) (1.2+6 s) | thore | Public domain |
| cheer_clapping_hurray | cheer | [Clapping hurray (cropped).oga](https://commons.wikimedia.org/wiki/File:Clapping_hurray_(cropped).oga) (0.3+6 s) | Starlite | Public domain |
| cheer_concert_applause | cheer | [Sound Effects - Applause after a concert.ogg](https://commons.wikimedia.org/wiki/File:Sound_Effects_-_Applause_after_a_concert.ogg) (10+6 s) | Amada44 | CC0 |
| cheer_f1_crowd | cheer | [F1-Race-Crowd-Applause-Air-Horns.wav](https://commons.wikimedia.org/wiki/File:F1-Race-Crowd-Applause-Air-Horns.wav) (20+6 s) | WebbFilmsUK | CC BY 4.0 |
| cheer_laughter_clap | cheer | [72844 lonemonk approx-800-laughter-and-clapter-1.wav](https://commons.wikimedia.org/wiki/File:72844_lonemonk_approx-800-laughter-and-clapter-1.wav) (1+6 s) | lonemonk on freesound.org | CC BY 3.0 |
| cheer_ohhh_ahhh | cheer | [Ohhh ahhh.ogg](https://commons.wikimedia.org/wiki/File:Ohhh_ahhh.ogg) (0+4.5 s) | starlite | Public domain |
