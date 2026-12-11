export async function onRequestGet({ env }) {
    const aiReady = Boolean(env.DEEPSEEK_API_KEY && env.DEEPSEEK_API_KEY.trim().length > 5);
    const cloudReady = Boolean(env.SUPABASE_URL && env.SUPABASE_KEY);
    const hasAzure = Boolean(env.AZURE_SPEECH_KEY && env.AZURE_SPEECH_REGION);
    const hasDashScope = Boolean(env.DASHSCOPE_API_KEY && env.DASHSCOPE_API_KEY.trim().length > 5);
    const ttsProvider = hasAzure ? 'azure' : (hasDashScope ? 'dashscope' : null);
    const visionReady = hasDashScope;
    const dailyLimit = Math.max(1, parseInt(env.DAILY_AI_LIMIT || '10', 10) || 10);

    return new Response(
        JSON.stringify({
            ok: true,
            aiReady,
            visionReady,
            cloudReady,
            ttsReady: Boolean(ttsProvider),
            ttsProvider,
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
