import mongoose from "mongoose";
await mongoose.connect();
const userSchema = new mongoose.Schema({
    userid: { type: String, required: true },
    username: { type: String, required: true },
    img: { type: String, required: true },
    password: { type: String, required: true },
    money: { type: Number, required: true },
    orderlist: { type: Array, required: true },
    orderhistory: { type: Array, required: true, index: true }
});
export const User = mongoose.model("users", userSchema);
