export async function onRequestGet({ env }) {
    const aiReady = Boolean(env.DEEPSEEK_API_KEY && env.DEEPSEEK_API_KEY.trim().length > 5);
    const cloudReady = Boolean(env.SUPABASE_URL && env.SUPABASE_KEY);
    const ttsReady = Boolean(env.AZURE_SPEECH_KEY && env.AZURE_SPEECH_REGION);
    const dailyLimit = Math.max(1, parseInt(env.DAILY_AI_LIMIT || '10', 10) || 10);

    return new Response(
        JSON.stringify({
            ok: true,
            aiReady,
            cloudReady,
            ttsReady,
            dailyLimit,
            provider: 'deepseek'
        }),
        {
            status: 200,
            headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store'
            }
        }
    );
}
