require("dotenv").config();

const OpenAI = require("openai");

const client = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

async function testAPI() {
  try {
    if (!process.env.OPENAI_API_KEY) {
      throw new Error("OPENAI_API_KEY is missing. Add it to your .env file.");
    }

    const response = await client.responses.create({
      model: process.env.OPENAI_MODEL || "gpt-4o-mini",
      input: "Reply: OpenAI API connection successful.",
    });

    console.log("API connection successful");
    console.log("Model used:", response.model);
    console.log("Response:", response.output_text);
  } catch (error) {
    console.error("API error:", error.message);
  }
}

testAPI();




